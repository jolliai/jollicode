//! Follows a managed service across port and password changes. A failed connection or 401 triggers rediscovery for
//! future requests; replaying the failed request could duplicate a write.

use std::sync::{Arc, RwLock};

use futures_util::StreamExt;

use opencode_api::client::{Auth, Client};
use opencode_api::error::Error as ApiError;
use opencode_api::transport::{BoxFuture, ManagedRoute, Request, Response, Transport};
use opencode_local::paths::Paths;

use crate::connect::{self, Connection, Env, Source};
use crate::probe::Endpoint;

const UNVERIFIED: &str = "Waiting for a verified managed service";

/// Follows registered services across restarts. Managed clients also recheck fixed targets
/// (an explicit server or a standalone process) without ever redirecting them to a local service.
pub fn client(
    transport: Arc<dyn Transport>,
    connection: &Connection,
    paths: &Paths,
    env: &Env,
) -> Result<Client, ApiError> {
    let fixed = !matches!(connection.source, Source::Service { .. });
    if fixed && !env.managed {
        return connection.endpoint.client(transport);
    }
    let origin = opencode_api::js::parse_url(&connection.endpoint.url).map_err(|error| match error {
        opencode_api::js::UrlError::NonAsciiHost(_) => ApiError::Transport(error.to_string()),
        error => ApiError::Transport(format!("{}: {error}", connection.endpoint.url)),
    })?;
    let follow = Follow {
        inner: transport,
        origin: origin.origin(),
        fixed: fixed.then(|| connection.endpoint.clone()),
        route: RwLock::new(Route {
            url: origin,
            auth: connection.endpoint.auth.clone(),
            generation: 0,
            managed: env.managed.then(ManagedRoute::default),
        }),
        resolving: tokio::sync::Mutex::new(()),
        paths: paths.clone(),
        env: env.clone(),
    };
    connection.endpoint.client(Arc::new(follow))
}

struct Follow {
    inner: Arc<dyn Transport>,
    /// The origin the client was built for. Only requests to it are rerouted.
    origin: url::Origin,
    fixed: Option<Endpoint>,
    route: RwLock<Route>,
    /// Held while the service is found again, so concurrent failures find it once.
    resolving: tokio::sync::Mutex<()>,
    paths: Paths,
    env: Env,
}

struct Route {
    url: url::Url,
    auth: Option<Auth>,
    /// Counts the times the service was found again.
    generation: u64,
    managed: Option<ManagedRoute>,
}

impl Transport for Follow {
    fn send(&self, mut request: Request) -> BoxFuture<'_, Result<Response, String>> {
        Box::pin(async move {
            if request.url.origin() != self.origin {
                return self.inner.send(request).await;
            }
            // The event stream opens under the connection loop's connect timeout, which would cancel a
            // service start; the loop finds the service through `Transport::reconnect` instead.
            let stream = request.url.path().ends_with("/api/event");
            let (generation, managed) = self.reroute(&mut request);
            let result = match managed {
                None => self.inner.send(request).await,
                Some(route) => {
                    // Do not even construct the inner request once suspended. Some transports
                    // start work in send(), before the returned future is polled.
                    if route.invalidated.is_cancelled() {
                        return Err(UNVERIFIED.to_owned());
                    }
                    // A request already sent waits for its response through a recheck, and is cut off only when the
                    // recheck fails, is cancelled, or finds another address or credentials.
                    let send = async { self.inner.send(request).await };
                    let Some(result) = route.requests.run_until_cancelled(send).await else {
                        return Err(UNVERIFIED.to_owned());
                    };
                    result.map(|mut response| {
                        // A 401 from another request can start verification while SSE is still up. The stream ends as
                        // soon as a recheck starts, even one that will succeed: the next `server.connected` is what
                        // makes the TUI reopen the client MCP connection the recheck revoked.
                        if stream {
                            response.body = response.body.take_until(route.invalidated.cancelled_owned()).boxed();
                        }
                        response
                    })
                }
            };
            // A transport error or 401.
            if !stream && !result.as_ref().is_ok_and(|response| response.status != 401) {
                self.resolve(generation).await;
            }
            result
        })
    }

    fn reconnect(&self) -> BoxFuture<'_, bool> {
        Box::pin(async move {
            let generation = self.route.read().expect("route lock").generation;
            self.resolve(generation).await
        })
    }

    fn managed_route(&self) -> Option<ManagedRoute> {
        self.route.read().expect("route lock").managed.clone()
    }

    fn route(&self, url: url::Url) -> url::Url {
        self.endpoint(url, None).0
    }

    // The terminal socket's `ws:` URL has another origin than the client's `http:` one, so this compares host and
    // port only.
    fn endpoint(&self, mut url: url::Url, auth: Option<&Auth>) -> (url::Url, Option<Auth>) {
        let url::Origin::Tuple(_, host, port) = &self.origin else { return (url, auth.cloned()) };
        if url.host_str() != Some(&host.to_string()) || url.port_or_known_default() != Some(*port) {
            return (url, auth.cloned());
        }
        let route = self.route.read().expect("route lock");
        point(&route.url, &mut url);
        (url, route.auth.clone())
    }
}

// Points `url` at `route`'s host and port, keeping a socket scheme a socket scheme.
fn point(route: &url::Url, url: &mut url::Url) {
    let secure = route.scheme() == "https";
    let scheme = match url.scheme() {
        "ws" | "wss" if secure => "wss",
        "ws" | "wss" => "ws",
        _ => route.scheme(),
    };
    // The URL has a host, so these cannot fail.
    let _ = url.set_scheme(scheme);
    let _ = opencode_api::js::set_host(url, route.host_str());
    let _ = url.set_port(route.port());
}

impl Follow {
    // Points `request` at the current route and returns the route's generation.
    fn reroute(&self, request: &mut Request) -> (u64, Option<ManagedRoute>) {
        let route = self.route.read().expect("route lock");
        let snapshot = (route.generation, route.managed.clone());
        if self.fixed.is_some() {
            return snapshot;
        }
        point(&route.url, &mut request.url);
        request.headers.retain(|(name, _)| name != "authorization");
        if let Some(auth) = &route.auth {
            request.headers.push(("authorization".to_owned(), format!("Basic {}", auth.token())));
        }
        snapshot
    }

    // Rediscovers the service unless another request has already advanced `generation`.
    async fn resolve(&self, generation: u64) -> bool {
        let _resolving = self.resolving.lock().await;
        let terminals = {
            let route = self.route.read().expect("route lock");
            if route.generation != generation {
                return !route.managed.as_ref().is_some_and(|managed| managed.invalidated.is_cancelled());
            }
            // Suspend before any probe. Failure or cancellation leaves every clone suspended, and drops the guards:
            // attached terminals and requests already sent are cut off unless a successful recheck disarms them.
            route.managed.as_ref().map(|managed| {
                managed.invalidated.cancel();
                (managed.terminals.clone().drop_guard(), managed.requests.clone().drop_guard())
            })
        };
        let found = match &self.fixed {
            Some(endpoint) => connect::check_managed(self.inner.clone(), endpoint).await.map(|()| endpoint.clone()),
            None => {
                connect::reconnect(self.inner.clone(), &self.paths, &self.env).await.map(|found| found.service.endpoint)
            }
        };
        let endpoint = match found {
            Ok(endpoint) => endpoint,
            Err(error) => {
                if self.fixed.is_some() {
                    log::warn!("managed policy check failed for {}", self.origin.ascii_serialization());
                } else {
                    log::warn!("service.reconnect failed: {error}");
                }
                return false;
            }
        };
        let Ok(url) = opencode_api::js::parse_url(&endpoint.url) else {
            log::warn!("service.reconnect found an invalid url: {}", endpoint.url);
            return false;
        };
        log::info!("service.reconnect origin={}", url.origin().ascii_serialization());
        let mut route = self.route.write().expect("route lock");
        let managed = terminals.map(|(terminals, requests)| {
            let mut next = ManagedRoute::default();
            if route.url == url && route.auth == endpoint.auth {
                let terminals = terminals.disarm();
                if !terminals.is_cancelled() {
                    next.terminals = terminals;
                }
                let requests = requests.disarm();
                if !requests.is_cancelled() {
                    next.requests = requests;
                }
            }
            next
        });
        *route = Route { url, auth: endpoint.auth, generation: generation + 1, managed };
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{Reply, Server};
    use opencode_api::generated::PtyID;
    use opencode_api::pty;
    use std::ffi::OsString;
    use std::sync::Mutex;

    const OLD: &str = "http://127.0.0.1:4096/api/info";
    const NEW: &str = "http://127.0.0.1:5000/api/info";
    const HEALTH: &str = r#"{"version":"2.0.0","pid":9,"urls":[],"paths":{"tmp":"/tmp"}}"#;

    /// Paths in a fresh home, with its state directory; the directory lasts as long as the guard.
    fn home() -> (opencode_util::temp::TempDir, Paths) {
        let dir = opencode_util::temp::tempdir().unwrap();
        let paths = Paths::from_vars(|name| match name {
            "HOME" => Some(OsString::from(dir.path())),
            "XDG_STATE_HOME" => Some(dir.path().join("state").into()),
            _ => None,
        })
        .unwrap();
        std::fs::create_dir_all(&paths.state).unwrap();
        (dir, paths)
    }

    fn register(paths: &Paths, port: u16, password: &str) {
        std::fs::write(
            paths.state.join("service-oc-x.json"),
            format!(r#"{{"url":"http://127.0.0.1:{port}","pid":9,"password":"{password}"}}"#),
        )
        .unwrap();
    }

    fn basic(password: &str) -> Option<String> {
        Some(format!("Basic {}", Auth::password(password).token()))
    }

    const POLICY: &str = "http://127.0.0.1:4096/api/experimental/jolli/policy";
    const ALLOW: &str = r#"{"managed":true,"policyVersion":1}"#;
    const DENY: &str = r#"{"managed":false,"policyVersion":1}"#;

    #[tokio::test]
    async fn rejected_reconnect_blocks_old_clients_until_a_verified_replacement() {
        let (_dir, paths) = home();
        register(&paths, 4096, "old");
        let server = Arc::new(
            Server::default()
                .reply(OLD, Reply::json(200, HEALTH))
                .replies(POLICY, [Reply::json(200, ALLOW), Reply::json(200, DENY)])
                .reply(NEW, Reply::json(200, HEALTH))
                .reply("http://127.0.0.1:5000/api/experimental/jolli/policy", Reply::json(200, ALLOW)),
        );
        let env = Env { managed: true, ..Default::default() };
        let connection = connect::resolve(server.clone(), &paths, &env, &Default::default()).await.unwrap();
        let client = client(server.clone(), &connection, &paths, &env).unwrap();
        let old = client.clone();
        assert!(!client.transport().reconnect().await);
        assert_eq!(server.requests().last(), Some(&(POLICY.into(), basic("old"))));
        let before = server.requests();
        let blocked = old.server_info().await;
        assert_eq!(server.requests(), before, "old client sent a request after policy rejection");
        assert!(blocked.is_err());

        register(&paths, 5000, "new");
        assert!(client.transport().reconnect().await);
        old.server_info().await.unwrap();
        assert_eq!(server.requests().last(), Some(&(NEW.into(), basic("new"))));
    }

    #[tokio::test]
    async fn managed_explicit_server_rechecks_only_its_original_endpoint() {
        const INFO: &str = "https://example.com/team/api/info";
        const CHECK: &str = "https://example.com/team/api/experimental/jolli/policy";
        let (_dir, paths) = home();
        register(&paths, 4096, "local");
        let server = Arc::new(
            Server::default()
                .reply(OLD, Reply::json(200, HEALTH))
                .reply(POLICY, Reply::json(200, ALLOW))
                .reply(INFO, Reply::json(200, HEALTH))
                .replies(CHECK, [Reply::json(200, ALLOW), Reply::Refused, Reply::json(200, ALLOW)]),
        );
        let env = Env::from_vars(|key| match key {
            "JOLLICODE_PASSWORD" => Some("remote".into()),
            "JOLLICODE_MANAGED_CLI" => Some("1".into()),
            _ => None,
        });
        let options = connect::Options { server: Some("https://example.com/team".into()), ..Default::default() };
        let connection = connect::resolve(server.clone(), &paths, &env, &options).await.unwrap();
        let client = client(server.clone(), &connection, &paths, &env).unwrap();
        assert!(!client.transport().reconnect().await, "must not switch to the local service");
        assert_eq!(server.requests().len(), 3, "missing explicit policy recheck");
        assert!(client.server_info().await.is_err());
        assert!(client.transport().reconnect().await);
        client.server_info().await.unwrap();
        assert_eq!(server.requests(), [INFO, CHECK, CHECK, CHECK, INFO].map(|url| (url.to_owned(), basic("remote"))));
    }

    #[tokio::test]
    async fn pending_and_cancelled_checks_leave_no_route_for_other_clients() {
        let (_dir, paths) = home();
        let server = Arc::new(Server::default().reply(OLD, Reply::json(200, HEALTH)).reply(POLICY, Reply::Hang));
        let connection = Connection {
            endpoint: Endpoint::new("http://127.0.0.1:4096", None),
            version: String::new(),
            source: Source::Server,
            warning: None,
        };
        let client = client(server.clone(), &connection, &paths, &Env { managed: true, ..Default::default() }).unwrap();
        let route = client.transport().managed_route().unwrap();
        let mut checking = client.transport().reconnect();
        assert!(futures_util::FutureExt::now_or_never(&mut checking).is_none());
        assert_eq!(server.requests(), [(POLICY.into(), None)]);
        let during = client.server_info().await;
        assert_eq!(server.requests().len(), 1, "request escaped during verification");
        assert!(during.is_err());
        drop(checking);
        assert!(route.terminals.is_cancelled(), "cancelled recheck left terminal attached");
        let after = client.server_info().await;
        assert_eq!(server.requests().len(), 1, "cancelled verification restored old access");
        assert!(after.is_err());
    }

    #[tokio::test]
    async fn unauthorized_request_revokes_an_open_stream_without_replaying_the_request() {
        let (_dir, paths) = home();
        register(&paths, 4096, "old");
        let server = Arc::new(
            Server::default()
                .reply(OLD, Reply::json(200, HEALTH))
                .reply("http://127.0.0.1:4096/api/event", Reply::json(200, "old event"))
                .reply("http://127.0.0.1:4096/api/write", Reply::json(401, "{}"))
                .replies(POLICY, [Reply::json(200, ALLOW), Reply::json(200, DENY)]),
        );
        let env = Env { managed: true, ..Default::default() };
        let connection = connect::resolve(server.clone(), &paths, &env, &Default::default()).await.unwrap();
        let client = client(server.clone(), &connection, &paths, &env).unwrap();
        let send = |method, path: &str| {
            let call = opencode_api::client::Call::new(method, path.into(), 200, &[]);
            client.transport().send(client.prepare(call).unwrap())
        };
        let mut stream = send("GET", "/api/event").await.unwrap();
        assert_eq!(send("POST", "/api/write").await.unwrap().status, 401);
        assert_eq!(server.requests().last(), Some(&(POLICY.into(), basic("old"))));
        assert!(stream.body.next().await.is_none(), "old SSE body survived failed verification");
        assert!(send("POST", "/api/write").await.is_err());
        assert_eq!(server.requests().iter().filter(|(url, _)| url.ends_with("/api/write")).count(), 1);
    }

    #[tokio::test]
    async fn a_request_already_sent_waits_through_a_successful_recheck_of_the_same_owner() {
        const SHELL: &str = "http://127.0.0.1:4096/api/session/ses_1/shell";
        let (_dir, paths) = home();
        register(&paths, 4096, "old");
        let server = Arc::new(
            Server::default()
                .reply(OLD, Reply::json(200, HEALTH))
                .reply("http://127.0.0.1:4096/api/event", Reply::Open("data: {}\n\n"))
                .reply(SHELL, Reply::Hang)
                .replies(POLICY, [Reply::json(200, ALLOW), Reply::json(200, ALLOW), Reply::json(200, DENY)]),
        );
        let env = Env { managed: true, ..Default::default() };
        let connection = connect::resolve(server.clone(), &paths, &env, &Default::default()).await.unwrap();
        let client = client(server.clone(), &connection, &paths, &env).unwrap();
        let events = opencode_api::client::Call::new("GET", "/api/event".into(), 200, &[]);
        let mut stream = client.transport().send(client.prepare(events).unwrap()).await.unwrap();
        assert!(stream.body.next().await.is_some());
        let call = opencode_api::client::Call::new("POST", "/api/session/ses_1/shell".into(), 204, &[]);
        let mut shell = client.transport().send(client.prepare(call).unwrap());
        assert!(futures_util::FutureExt::now_or_never(&mut shell).is_none());
        // The server is still running the command: a successful recheck must not fail its caller into a retry.
        assert!(client.transport().reconnect().await);
        assert!(
            futures_util::FutureExt::now_or_never(&mut shell).is_none(),
            "a successful recheck failed a request already sent"
        );
        // The event stream still ends, so the next `server.connected` reopens what the recheck revoked (client MCP).
        let ended = tokio::time::timeout(std::time::Duration::from_secs(1), stream.body.next()).await;
        assert!(matches!(ended, Ok(None)), "the event stream outlived a recheck");
        assert!(!client.transport().reconnect().await);
        assert_eq!(shell.await.unwrap_err(), UNVERIFIED, "a rejected recheck left the request waiting");
        assert_eq!(server.requests().iter().filter(|(url, _)| url == SHELL).count(), 1);
    }

    #[tokio::test]
    async fn only_a_successful_same_owner_recheck_keeps_attached_terminals() {
        let (_dir, paths) = home();
        register(&paths, 4096, "old");
        let server = Arc::new(Server::default().reply(OLD, Reply::json(200, HEALTH)).replies(
            POLICY,
            [
                Reply::json(200, ALLOW),
                Reply::json(200, ALLOW),
                Reply::json(200, ALLOW),
                Reply::json(200, DENY),
                Reply::json(200, ALLOW),
            ],
        ));
        let env = Env { managed: true, ..Default::default() };
        let connection = connect::resolve(server.clone(), &paths, &env, &Default::default()).await.unwrap();
        let client = client(server.clone(), &connection, &paths, &env).unwrap();
        let transport = client.transport();
        let initial = transport.managed_route().unwrap();
        assert!(transport.reconnect().await);
        assert!(!initial.terminals.is_cancelled(), "same verified terminal was dropped");
        register(&paths, 4096, "changed");
        assert!(transport.reconnect().await);
        assert!(initial.terminals.is_cancelled(), "old PTY survived a password change");
        let next = transport.managed_route().unwrap();
        assert!(!transport.reconnect().await);
        assert!(next.terminals.is_cancelled(), "old PTY survived policy rejection");
        assert!(transport.reconnect().await);
        assert!(!transport.managed_route().unwrap().terminals.is_cancelled(), "recovery retained revoked PTY state");
    }

    #[tokio::test]
    async fn a_managed_client_follows_a_restarted_service() {
        let (_dir, paths) = home();
        register(&paths, 4096, "old");
        // The old service answers discovery, then is gone; the new one answers from the start.
        let server = Arc::new(
            Server::default()
                .replies(OLD, [Reply::json(200, HEALTH), Reply::Refused])
                .reply(NEW, Reply::json(200, HEALTH)),
        );
        let env = Env { ts_bin: Some("/nonexistent/opencode-ts".to_owned()), ..Env::default() };
        let options = connect::Options::default();
        let connection = connect::resolve(server.clone(), &paths, &env, &options).await.unwrap();
        let client = client(server.clone(), &connection, &paths, &env).unwrap();
        register(&paths, 5000, "new");
        let info = || client.server_info();
        // The failed request finds the service again but is not retried.
        assert!(info().await.is_err());
        assert_eq!(info().await.unwrap().version, "2.0.0");
        let requests = server.requests();
        assert_eq!(
            requests,
            [
                (OLD.to_owned(), basic("old")),
                (OLD.to_owned(), basic("old")),
                (NEW.to_owned(), basic("new")),
                (NEW.to_owned(), basic("new")),
            ]
        );
        // A request is checked against the origin the client was built for, and the transport reroutes it after.
        let call = |path: &str| opencode_api::client::Call::new("GET", path.to_owned(), 200, &[]);
        let request = client.prepare(call("/api/info")).unwrap();
        assert_eq!(client.transport().route(request.url).as_str(), NEW);
        assert!(client.prepare(call("/http://127.0.0.1:5000/api/info")).is_err());
    }

    #[tokio::test]
    async fn a_terminal_socket_follows_a_restarted_service() {
        const OLD_TOKEN: &str = "http://127.0.0.1:4096/api/experimental/persistent-pty/pty_1/connect-token";
        const NEW_TOKEN: &str = "http://127.0.0.1:5000/api/experimental/persistent-pty/pty_1/connect-token";
        let (_dir, paths) = home();
        register(&paths, 4096, "old");
        let server = Arc::new(
            Server::default()
                .reply(OLD, Reply::json(200, HEALTH))
                .reply(OLD_TOKEN, Reply::Refused)
                .reply(NEW, Reply::json(200, HEALTH))
                .reply(NEW_TOKEN, Reply::json(200, r#"{"data":{"ticket":"t1","expires_in":60}}"#)),
        );
        let env = Env { ts_bin: Some("/nonexistent/opencode-ts".to_owned()), ..Env::default() };
        let connection = connect::resolve(server.clone(), &paths, &env, &Default::default()).await.unwrap();
        let client = client(server.clone(), &connection, &paths, &env).unwrap();
        register(&paths, 5000, "new");
        let input = pty::ConnectInput {
            pty_id: PtyID("pty_1".to_owned()),
            cursor: 0,
            attachment_id: "attachment-1".to_owned(),
            takeover: false,
        };
        let opened = Mutex::new(Vec::new());
        let connector = |url: url::Url| {
            opened.lock().unwrap().push(url.to_string());
            Ok(pty::pair().0)
        };
        // The refused ticket request finds the restarted service; the next connect goes there.
        assert!(pty::connect(&client, &connector, &input).await.is_err());
        pty::connect(&client, &connector, &input).await.unwrap();
        assert_eq!(
            *opened.lock().unwrap(),
            [
                "ws://127.0.0.1:5000/api/experimental/persistent-pty/pty_1/connect?ticket=t1&cursor=0&attachment_id=attachment-1&takeover=false&input_protocol=1"
            ]
        );
    }

    #[tokio::test]
    async fn a_socket_endpoint_follows_a_restarted_service() {
        let (_dir, paths) = home();
        register(&paths, 4096, "old");
        let server = Arc::new(
            Server::default()
                .replies(OLD, [Reply::json(200, HEALTH), Reply::Refused])
                .reply(NEW, Reply::json(200, HEALTH)),
        );
        let env = Env { ts_bin: Some("/nonexistent/opencode-ts".to_owned()), ..Env::default() };
        let connection = connect::resolve(server.clone(), &paths, &env, &Default::default()).await.unwrap();
        let client = client(server.clone(), &connection, &paths, &env).unwrap();
        let endpoint = || {
            let (url, auth) = client.transport().endpoint(client.base_url().clone(), client.credentials());
            (url.to_string(), auth.map(|auth| auth.token()))
        };
        let token = |password: &str| Some(Auth::password(password).token());
        assert_eq!(endpoint(), ("http://127.0.0.1:4096/".to_owned(), token("old")));
        register(&paths, 5000, "new");
        assert!(client.server_info().await.is_err());
        assert_eq!(endpoint(), ("http://127.0.0.1:5000/".to_owned(), token("new")));
        // Another origin keeps its own address and credentials.
        let other = Auth::password("other");
        let (url, auth) =
            client.transport().endpoint(opencode_api::js::parse_url("http://example.com/").unwrap(), Some(&other));
        assert_eq!(url.as_str(), "http://example.com/");
        assert!(auth == Some(other));
    }

    #[tokio::test]
    async fn a_client_of_an_explicit_server_is_not_rerouted() {
        let server = Arc::new(Server::default());
        let connection = Connection {
            endpoint: Endpoint::new("http://127.0.0.1:4096", Some("pw".to_owned())),
            version: String::new(),
            source: Source::Server,
            warning: None,
        };
        let (_dir, paths) = home();
        let client = client(server.clone(), &connection, &paths, &Env::default()).unwrap();
        assert!(client.server_info().await.is_err());
        // Only the request itself: no discovery ran.
        assert_eq!(server.requests().len(), 1);
    }

    #[tokio::test]
    async fn a_registered_url_with_a_non_ascii_host_is_an_error() {
        let url = "https://Bücher.example";
        let (_dir, paths) = home();
        let file = paths.state.join("service-oc-x.json");
        let server = Arc::new(Server::default());
        let registration = opencode_local::registration::Registration {
            id: None,
            version: None,
            url: url.to_owned(),
            pid: 9,
            password: None,
            managed: false,
            gateway_pinned: false,
            pending: false,
            process_identity: None,
        };
        let probe = crate::probe::probe(server.as_ref(), &registration, std::time::Duration::from_secs(1)).await;
        assert!(probe.service.is_none() && !probe.timed_out);
        let connection = Connection {
            endpoint: Endpoint::new(url, None),
            version: String::new(),
            source: Source::Service { channel: "oc-x".to_owned(), file, pid: 9 },
            warning: None,
        };
        let Err(ApiError::Transport(message)) = client(server.clone(), &connection, &paths, &Env::default()) else {
            panic!("a non-ASCII host connected");
        };
        assert_eq!(message, format!("{url}: {}", opencode_api::js::ASCII_HOST));
        assert!(server.requests().is_empty());
    }
}
