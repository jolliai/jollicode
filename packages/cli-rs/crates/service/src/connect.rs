//! Resolves an explicit server, standalone process, or shared service. Only the client's own channel is eligible for
//! version replacement.

use opencode_api::error::Error as ApiError;
use opencode_api::transport::Transport;
use opencode_local::channel::Channels;
use opencode_local::paths::{APP, Paths};
use opencode_local::registration;
use opencode_local::service_config::{self, ServiceConfig};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use crate::discover;
use crate::ensure;
use crate::probe::{Endpoint, LocalService};
use crate::standalone;
use crate::ts_command::TsCommand;

pub use crate::ensure::Reason;

pub const SERVER_TIMEOUT: Duration = Duration::from_secs(5);

/// What the command line asked for.
#[derive(Clone, Debug, Default)]
pub struct Options {
    pub server: Option<String>,
    pub standalone: bool,
    /// This client's version, for the mismatch warning.
    pub client_version: String,
    /// Use a standalone server instead of starting the service when none runs (`autostart: false`,
    /// which `run` uses so a one-off run leaves no service behind).
    pub standalone_fallback: bool,
    /// Restart a mismatched service in the client's own channel using the resolved TypeScript binary. Otherwise
    /// accept any version.
    pub replace: bool,
    /// Runs once before the service is started or restarted, for "Starting background server..." and "Restarting
    /// background server (version mismatch)...".
    pub on_start: Option<fn(&ensure::Reason)>,
}

/// The environment `resolve` reads.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct Env {
    /// Jolli password settings take precedence over the two legacy OpenCode aliases.
    pub password: Option<Password>,
    /// `OPENCODE_CHANNEL`.
    pub channel: Option<String>,
    /// `OPENCODE_PRINT_LOGS=1`, which `--print-logs` sets.
    pub print_logs: bool,
    /// `OPENCODE_TS_BIN`, the TypeScript binary that serves.
    pub ts_bin: Option<String>,
    /// JOLLI: `JOLLICODE_MANAGED_CLI` (or `OPENCODE_MANAGED_CLI`) is `1` or `true`: started by the managed launcher
    /// (`ManagedLauncher.requested`). Such a client and an ordinary one never replace each other's service.
    pub managed: bool,
}

#[derive(Clone, PartialEq, Eq)]
pub struct Password {
    key: &'static str,
    value: String,
}

impl std::fmt::Debug for Env {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Env")
            .field("password", &self.password.as_ref().map(|_| "<redacted>"))
            .field("channel", &self.channel)
            .field("print_logs", &self.print_logs)
            .field("ts_bin", &self.ts_bin)
            .field("managed", &self.managed)
            .finish()
    }
}

impl Env {
    pub fn from_env() -> Self {
        Self::from_vars(|name| std::env::var(name).ok())
    }

    pub fn from_vars(var: impl Fn(&str) -> Option<String>) -> Self {
        // Preserve empty settings so fallback only happens when a variable is absent.
        Self {
            password: [
                "JOLLICODE_PASSWORD",
                "JOLLICODE_SERVER_PASSWORD",
                "OPENCODE_PASSWORD",
                "OPENCODE_SERVER_PASSWORD",
            ]
            .into_iter()
            .find_map(|key| var(key).map(|value| Password { key, value })),
            channel: var("OPENCODE_CHANNEL").filter(|channel| !channel.is_empty()),
            print_logs: var("OPENCODE_PRINT_LOGS").as_deref() == Some("1"),
            ts_bin: var(TsCommand::VAR),
            managed: ["JOLLICODE_MANAGED_CLI", "OPENCODE_MANAGED_CLI"]
                .into_iter()
                .find_map(var)
                .is_some_and(|value| value == "1" || value.to_lowercase() == "true"),
        }
    }

    fn ts(&self) -> TsCommand {
        self.ts_with(|name| std::env::var_os(name), cfg!(windows), opencode_util::bundle::server())
    }

    /// `ts_bin` stands in for `OPENCODE_TS_BIN`; `PATH` and `PATHEXT` come from `var`; `bundled` is the binary
    /// beside this executable.
    fn ts_with(
        &self,
        var: impl Fn(&str) -> Option<std::ffi::OsString>,
        windows: bool,
        bundled: Option<PathBuf>,
    ) -> TsCommand {
        TsCommand::resolve(
            |name| if name == TsCommand::VAR { self.ts_bin.clone().map(Into::into) } else { var(name) },
            windows,
            bundled,
        )
    }
}

/// A server the client can use.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Connection {
    pub endpoint: Endpoint,
    /// The version the server reported.
    pub version: String,
    pub source: Source,
    /// A warning already printed for an explicit server. A discovered service's version mismatch is only logged.
    pub warning: Option<String>,
}

/// Where the server came from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Source {
    /// `--server`.
    Server,
    /// A registered background service, found or started, and the process it answered from.
    Service { channel: String, file: PathBuf, pid: u32 },
    /// A private server for this client; dropping the last handle stops it.
    Standalone(Arc<standalone::Server>),
}

impl Connection {
    /// The executable the server's process runs, for a service or a standalone server, which run on this machine; not
    /// for `--server`, which may be on another. `None` where the platform does not tell
    /// ([`discover::process_executable`]).
    pub fn executable(&self) -> Option<PathBuf> {
        match &self.source {
            Source::Server => None,
            Source::Service { pid, .. } => discover::process_executable(*pid),
            Source::Standalone(server) => discover::process_executable(server.pid),
        }
    }
}

/// A connection failure, with the TypeScript client's text.
#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct Error {
    pub message: String,
    /// Set for tagged upstream errors such as `ServiceConfig.InvalidError` so the CLI prints their tag.
    pub tag: Option<&'static str>,
}

impl Error {
    fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), tag: None }
    }

    fn config(error: service_config::Error) -> Self {
        match &error {
            service_config::Error::InvalidConfig { .. } => {
                Self { message: error.to_string(), tag: Some(service_config::INVALID_ERROR_TAG) }
            }
            _ => Self::new(format!("Failed to read the service config: {error}")),
        }
    }
}

/// Finds the server to use: `--server`, else standalone, else a registered service. A client the managed launcher
/// started then confirms the service's frozen policy before it is used (JOLLI, `ServerConnection.resolve`).
pub async fn resolve(
    transport: Arc<dyn Transport>,
    paths: &Paths,
    env: &Env,
    options: &Options,
) -> Result<Connection, Error> {
    let connection = target(transport.clone(), paths, env, options).await?;
    if env.managed {
        check_managed(transport, &connection.endpoint).await?;
    }
    Ok(connection)
}

async fn target(
    transport: Arc<dyn Transport>,
    paths: &Paths,
    env: &Env,
    options: &Options,
) -> Result<Connection, Error> {
    if options.server.is_some() && options.standalone {
        return Err(Error::new("--server and --standalone cannot be combined"));
    }
    if let Some(url) = &options.server {
        if let Some(password) = &env.password
            && password.value.is_empty()
        {
            return Err(Error::new(format!("{} is empty. Set a password or unset the variable.", password.key)));
        }
        let endpoint = Endpoint::new(url, env.password.as_ref().map(|password| password.value.clone()));
        let version = server_version(transport, &endpoint).await?;
        let warning = mismatch(&endpoint, &version, options);
        if let Some(warning) = &warning {
            eprintln!("{warning}");
        }
        return Ok(Connection { endpoint, version, source: Source::Server, warning });
    }
    if options.standalone {
        return start_standalone(env).await;
    }
    let channels = Channels::from_vars(|name| match name {
        "OPENCODE_CHANNEL" => env.channel.clone().map(Into::into),
        _ => None,
    });
    let config = ServiceConfig::new(paths, &channels.channel).read().map_err(Error::config)?;
    if config.disabled == Some(true) {
        return start_standalone(env).await;
    }
    let own = registration::Files::new(paths, &channels.channel).file;
    // A `local` build only replaces services in channel `local`, as the TypeScript build does.
    let replace = options.replace && (options.client_version != "local" || channels.channel == "local");
    let (found, replace_unready) = match discover::discover_with(
        transport.as_ref(),
        paths,
        env.channel.as_deref(),
        &discover::Owner::new(env.ts()),
    )
    .await
    {
        Ok(found) => (found, false),
        Err(_) if options.standalone_fallback => return start_standalone(env).await,
        // Discovery excludes starting and failed owners. A managed version replacement can still use a health reply
        // from its own channel. Ensure checks the managed registration and re-probes before stopping that instance.
        Err(ref missing)
            if env.managed
                && replace
                && let Some(service) = missing.own_unready.as_deref()
                && restarts(env, service, &options.client_version).await =>
        {
            (discover::Found { service: service.clone(), file: own.clone(), channel: discover::channel_of(&own) }, true)
        }
        Err(missing) => (
            ensure_missing(transport.clone(), paths, env, &config, own.clone(), options.on_start, missing).await?,
            false,
        ),
    };
    let found = if replace_unready
        || (replace && found.file == own && restarts(env, &found.service, &options.client_version).await)
    {
        run_ensure(transport, paths, env, &config, found.file, Some(options.client_version.clone()), options.on_start)
            .await?
    } else {
        found
    };
    log::info!(
        "service connected channel={} file={} url={}",
        found.channel,
        found.file.display(),
        found.service.endpoint.url
    );
    let version = found.service.version.clone().unwrap_or_default();
    if let Some(warning) = mismatch(&found.service.endpoint, &version, options) {
        log::warn!("{warning}");
    }
    let pid = found.service.registration.pid;
    Ok(Connection {
        endpoint: found.service.endpoint,
        version,
        source: Source::Service { channel: found.channel, file: found.file, pid },
        warning: None,
    })
}

/// Rediscovers the registered service after disconnecting, starting one quietly if necessary. A client the managed
/// launcher started checks it again: it may not be the service that passed before.
pub async fn reconnect(transport: Arc<dyn Transport>, paths: &Paths, env: &Env) -> Result<discover::Found, Error> {
    let found = rediscover(transport.clone(), paths, env).await?;
    if env.managed {
        check_managed(transport, &found.service.endpoint).await?;
    }
    Ok(found)
}

async fn rediscover(transport: Arc<dyn Transport>, paths: &Paths, env: &Env) -> Result<discover::Found, Error> {
    match discover::discover_with(transport.as_ref(), paths, env.channel.as_deref(), &discover::Owner::new(env.ts()))
        .await
    {
        Ok(found) => Ok(found),
        Err(missing) => {
            let channel = Channels::from_vars(|name| match name {
                "OPENCODE_CHANNEL" => env.channel.clone().map(Into::into),
                _ => None,
            })
            .channel;
            let config = ServiceConfig::new(paths, &channel).read().map_err(Error::config)?;
            let file = registration::Files::new(paths, &channel).file;
            ensure_missing(transport, paths, env, &config, file, None, missing).await
        }
    }
}

// Never start a second service beside one that is starting or unresponsive.
async fn ensure_missing(
    transport: Arc<dyn Transport>,
    paths: &Paths,
    env: &Env,
    config: &service_config::Info,
    file: PathBuf,
    on_start: Option<fn(&ensure::Reason)>,
    missing: discover::Missing,
) -> Result<discover::Found, Error> {
    if missing.pending.is_none()
        && let Some(reason) = missing.reason
    {
        return Err(Error::new(reason));
    }
    run_ensure(transport, paths, env, config, missing.pending.unwrap_or(file), None, on_start).await
}

// A development client and its server binary can have different versions. A restart that cannot fix the mismatch
// would restart the service on every launch: never restart through the binary the service already runs, or through
// one that reports the service's version. Try the binary if its version probe times out.
async fn restarts(env: &Env, service: &LocalService, client_version: &str) -> bool {
    let running = service.version.as_deref();
    if running == Some(client_version) {
        return false;
    }
    let ts = env.ts();
    if discover::runs(&ts, service.registration.pid) {
        log::info!(
            "background service version={} differs from this client's {client_version}, but it runs {:?}, which a restart would start again; not restarted",
            running.unwrap_or_default(),
            ts.program
        );
        return false;
    }
    let binary = discover::binary_version(&ts).await;
    if binary.is_some() && binary.as_deref() == running {
        log::info!(
            "background service version={} differs from this client's {client_version}, but {:?} starts the same version; not restarted",
            running.unwrap_or_default(),
            ts.program
        );
        return false;
    }
    true
}

// `ensure` on `file` with the service config's environment, requiring `version` of the service registered there.
async fn run_ensure(
    transport: Arc<dyn Transport>,
    paths: &Paths,
    env: &Env,
    config: &service_config::Info,
    file: PathBuf,
    version: Option<String>,
    on_start: Option<fn(&ensure::Reason)>,
) -> Result<discover::Found, Error> {
    let mut ensure_options = ensure::Options::new(file, paths.state.clone(), &env.ts());
    ensure_options.env = service_config::process_env(config.env.as_ref()).unwrap_or_default().into_iter().collect();
    ensure_options.version = version;
    ensure_options.managed = env.managed;
    let ensured = ensure::ensure(transport, &ensure_options, &mut |reason| {
        if let Some(on_start) = on_start {
            on_start(&reason);
        }
    })
    .await
    .map_err(|error| Error::new(error.0))?;
    Ok(discover::Found { channel: discover::channel_of(&ensured.file), service: ensured.service, file: ensured.file })
}

fn mismatch(endpoint: &Endpoint, version: &str, options: &Options) -> Option<String> {
    (version != options.client_version).then(|| {
        format!(
            "Warning: Server at {} has version {version}; this client is {}. Continuing anyway.",
            endpoint.url, options.client_version
        )
    })
}

/// JOLLI: the policy version this build's managed launcher requires (`Jolli.MANAGED_POLICY_VERSION`).
const MANAGED_POLICY_VERSION: i64 = 1;

/// JOLLI: what a managed launcher tells the student when it keeps a service it cannot use or verify.
pub fn managed_guidance(message: &str) -> String {
    format!(
        "{message} Finish or stop its sessions, run `{APP} service stop`, then start Jolli Code again from the managed launcher so it starts a managed service."
    )
}

/// JOLLI: `ManagedLauncher.check`. Confirms that the service was started as a managed service with this build's policy
/// version, before any project Location or request; it never stops or replaces the service.
pub async fn check_managed(transport: Arc<dyn Transport>, endpoint: &Endpoint) -> Result<(), Error> {
    let url = &endpoint.url;
    let refusal = |message: String| Error::new(managed_guidance(&message));
    let unconfirmed = || refusal(format!("Could not confirm that the Jolli Code service at {url} is managed."));
    let client = endpoint.client(transport).map_err(|_| unconfirmed())?;
    let policy = match tokio::time::timeout(Duration::from_secs(5), client.experimental_jolli_policy_get()).await {
        Ok(Ok(policy)) => policy,
        Ok(Err(ApiError::UnexpectedStatus { status: 404 } | ApiError::Status { status: 404, .. })) => {
            return Err(refusal(format!("The Jolli Code service at {url} is too old to report a managed policy.")));
        }
        _ => return Err(unconfirmed()),
    };
    if !policy.managed {
        return Err(refusal(format!("The Jolli Code service at {url} was not started as a managed service.")));
    }
    if policy.policy_version != MANAGED_POLICY_VERSION {
        return Err(refusal(format!(
            "The managed Jolli Code service at {url} enforces policy version {}; this launcher requires version {MANAGED_POLICY_VERSION}.",
            policy.policy_version
        )));
    }
    Ok(())
}

async fn server_version(transport: Arc<dyn Transport>, endpoint: &Endpoint) -> Result<String, Error> {
    let client = endpoint.client(transport).map_err(|error| connect_error(endpoint, &error))?;
    match tokio::time::timeout(SERVER_TIMEOUT, client.server_info()).await {
        Ok(Ok(info)) => Ok(info.version),
        Ok(Err(error)) => Err(connect_error(endpoint, &error)),
        // The abort signal of the TypeScript client fails the fetch as a transport error.
        Err(_) => Err(Error::new(format!("Could not reach server at {}: The operation timed out.", endpoint.url))),
    }
}

fn connect_error(endpoint: &Endpoint, error: &ApiError) -> Error {
    let url = &endpoint.url;
    if error.reason() == "UnauthorizedError" {
        return Error::new(match endpoint.auth {
            None => format!("Server at {url} requires a password; set JOLLICODE_PASSWORD"),
            Some(_) => format!("Server at {url} rejected the password"),
        });
    }
    if let ApiError::Transport(cause) = error {
        return Error::new(format!("Could not reach server at {url}: {cause}"));
    }
    Error::new(format!("Server at {url} did not provide a compatible V2 health response: {error}"))
}

async fn start_standalone(env: &Env) -> Result<Connection, Error> {
    let directory = std::env::current_dir()
        .map_err(|error| Error::new(format!("Failed to read the working directory: {error}")))?;
    let server = standalone::start(&env.ts().standalone(), &directory, env.print_logs)
        .await
        .map_err(|error| Error::new(error.0))?;
    Ok(Connection {
        endpoint: server.endpoint.clone(),
        // The child is the TS binary this client runs; its version is not asked for.
        version: String::new(),
        source: Source::Standalone(Arc::new(server)),
        warning: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{Reply, Server};
    use std::ffi::OsString;
    use std::path::Path;

    fn paths(root: &Path) -> Paths {
        let state = root.join("state").into_os_string();
        let config = root.join("config").into_os_string();
        let paths = Paths::from_vars(|name| match name {
            "HOME" => Some(OsString::from(root)),
            "XDG_STATE_HOME" => Some(state.clone()),
            "XDG_CONFIG_HOME" => Some(config.clone()),
            _ => None,
        })
        .unwrap();
        std::fs::create_dir_all(&paths.state).unwrap();
        std::fs::create_dir_all(&paths.config).unwrap();
        paths
    }

    fn options(server: Option<&str>) -> Options {
        Options {
            server: server.map(str::to_owned),
            standalone: false,
            client_version: "1.0.0".to_owned(),
            standalone_fallback: false,
            replace: false,
            on_start: None,
        }
    }

    const URL: &str = "http://127.0.0.1:4096";
    const INFO: &str = "http://127.0.0.1:4096/api/info";
    const HEALTH: &str = r#"{"version":"2.0.0","pid":9,"urls":[],"paths":{"tmp":"/tmp"}}"#;

    async fn run(server: Server, env: Env, options: Options) -> (Result<Connection, Error>, Arc<Server>) {
        let dir = opencode_util::temp::tempdir().unwrap();
        let paths = paths(dir.path());
        let server = Arc::new(server);
        let result = resolve(server.clone(), &paths, &env, &options).await;
        (result, server)
    }

    fn message(result: Result<Connection, Error>) -> String {
        result.unwrap_err().message
    }

    #[tokio::test]
    async fn server_flag_connects_with_the_password_and_warns_on_a_mismatch() {
        let env = Env::from_vars(|name| (name == "OPENCODE_SERVER_PASSWORD").then(|| "pw".to_owned()));
        let replacing = Options { replace: true, ..options(Some(URL)) };
        let (result, server) = run(Server::default().reply(INFO, Reply::json(200, HEALTH)), env, replacing).await;
        let connection = result.unwrap();
        assert_eq!(connection.version, "2.0.0");
        assert_eq!(connection.source, Source::Server);
        assert_eq!(
            connection.warning.as_deref(),
            Some(
                "Warning: Server at http://127.0.0.1:4096 has version 2.0.0; this client is 1.0.0. Continuing anyway."
            )
        );
        assert_eq!(
            server.requests()[0].1.as_deref(),
            Some(format!("Basic {}", opencode_api::client::Auth::password("pw").token()).as_str())
        );
        assert!(!format!("{connection:?}").contains("pw"));
    }

    #[tokio::test]
    async fn server_flag_errors_use_the_typescript_texts() {
        let unauthorized =
            || Server::default().reply(INFO, Reply::json(401, r#"{"_tag":"UnauthorizedError","message":"no"}"#));
        let (result, _) = run(unauthorized(), Env::default(), options(Some(URL))).await;
        assert_eq!(message(result), "Server at http://127.0.0.1:4096 requires a password; set JOLLICODE_PASSWORD");
        let env = Env::from_vars(|name| match name {
            "JOLLICODE_PASSWORD" => Some("pw".to_owned()),
            "OPENCODE_PASSWORD" => Some("legacy".to_owned()),
            _ => None,
        });
        assert_eq!(env.password.as_ref().map(|password| password.value.as_str()), Some("pw"));
        let (result, _) = run(unauthorized(), env, options(Some(URL))).await;
        assert_eq!(message(result), "Server at http://127.0.0.1:4096 rejected the password");
        let (result, _) = run(Server::default(), Env::default(), options(Some(URL))).await;
        assert_eq!(message(result), "Could not reach server at http://127.0.0.1:4096: connection refused");
        let (result, _) =
            run(Server::default().reply(INFO, Reply::json(200, "{}")), Env::default(), options(Some(URL))).await;
        assert!(
            message(result)
                .starts_with("Server at http://127.0.0.1:4096 did not provide a compatible V2 health response: ")
        );
        let both = Options { standalone: true, ..options(Some(URL)) };
        let (result, _) = run(Server::default(), Env::default(), both).await;
        assert_eq!(message(result), "--server and --standalone cannot be combined");
    }

    #[tokio::test]
    async fn server_flag_reports_the_selected_empty_password_before_probing() {
        for key in ["JOLLICODE_PASSWORD", "JOLLICODE_SERVER_PASSWORD", "OPENCODE_PASSWORD", "OPENCODE_SERVER_PASSWORD"]
        {
            let env = Env::from_vars(|name| {
                if name == key {
                    return Some(String::new());
                }
                (name == "OPENCODE_SERVER_PASSWORD").then(|| "legacy".to_owned())
            });
            let (result, server) = run(Server::default(), env, options(Some(URL))).await;
            assert_eq!(message(result), format!("{key} is empty. Set a password or unset the variable."));
            assert!(server.requests().is_empty());
        }
    }

    // Expected (js-host-runtime): a service's executable is its process's, as Linux tells it; `--server` has none.
    #[test]
    fn a_services_executable_is_its_processs() {
        let connection =
            |source| Connection { endpoint: Endpoint::new(URL, None), version: String::new(), source, warning: None };
        assert_eq!(connection(Source::Server).executable(), None);
        let service = Source::Service { channel: "oc-x".to_owned(), file: PathBuf::new(), pid: std::process::id() };
        let found = connection(service).executable();
        if cfg!(target_os = "linux") {
            assert_eq!(found, Some(std::env::current_exe().unwrap()));
        }
    }

    #[tokio::test]
    async fn a_registered_service_is_used_without_flags() {
        let dir = opencode_util::temp::tempdir().unwrap();
        let paths = paths(dir.path());
        std::fs::write(
            paths.state.join("service-oc-x.json"),
            r#"{"url":"http://127.0.0.1:4096","pid":9,"version":"2.0.0","password":"p"}"#,
        )
        .unwrap();
        let server: Arc<dyn Transport> = Arc::new(Server::default().reply(INFO, Reply::json(200, HEALTH)));
        let connection = resolve(server.clone(), &paths, &Env::default(), &options(None)).await.unwrap();
        assert_eq!(connection.version, "2.0.0");
        assert_eq!(
            connection.source,
            Source::Service { channel: "oc-x".to_owned(), file: paths.state.join("service-oc-x.json"), pid: 9 }
        );
        assert_eq!(connection.warning, None);
        let endpoint = Endpoint::new(URL, None);
        assert!(mismatch(&endpoint, "2.0.0", &options(None)).is_some());
        let same = Options { client_version: "2.0.0".to_owned(), ..options(None) };
        assert_eq!(mismatch(&endpoint, "2.0.0", &same), None);
    }

    #[tokio::test]
    async fn a_managed_launcher_uses_only_a_managed_service_with_its_policy_version() {
        const POLICY: &str = "http://127.0.0.1:4096/api/experimental/jolli/policy";
        let check = |reply: Reply| async move {
            let server: Arc<dyn Transport> = Arc::new(Server::default().reply(POLICY, reply));
            check_managed(server, &Endpoint::new("http://127.0.0.1:4096", None)).await.map_err(|error| error.message)
        };
        assert!(check(Reply::json(200, r#"{"managed":true,"policyVersion":1}"#)).await.is_ok());
        let refused = [
            (Reply::json(200, r#"{"managed":false,"policyVersion":1}"#), "was not started as a managed service"),
            (Reply::json(200, r#"{"managed":true,"policyVersion":2}"#), "enforces policy version 2"),
            (Reply::json(404, "{}"), "too old to report a managed policy"),
            (Reply::Refused, "Could not confirm"),
        ];
        for (reply, expected) in refused {
            let error = check(reply).await.unwrap_err();
            assert!(error.contains(expected) && error.ends_with("starts a managed service."), "{error}");
        }
    }

    #[test]
    fn a_managed_launcher_is_told_by_its_environment() {
        let managed = |vars: &[(&str, &str)]| {
            Env::from_vars(|name| vars.iter().find(|(key, _)| *key == name).map(|(_, value)| value.to_string())).managed
        };
        assert!(!managed(&[]));
        assert!(managed(&[("JOLLICODE_MANAGED_CLI", "1")]));
        assert!(managed(&[("OPENCODE_MANAGED_CLI", "TRUE")]));
        assert!(!managed(&[("JOLLICODE_MANAGED_CLI", "0"), ("OPENCODE_MANAGED_CLI", "1")]));
    }

    // Never the real `opencode`: the child would inherit this process's real state directories.
    fn missing_ts() -> Env {
        Env { ts_bin: Some("/nonexistent/opencode-ts".to_owned()), ..Env::default() }
    }

    #[tokio::test]
    async fn no_service_starts_the_typescript_one() {
        let (result, _) = run(Server::default(), missing_ts(), options(None)).await;
        let text = message(result);
        assert!(text.starts_with("Failed to start server: /nonexistent/opencode-ts: "), "{text}");
        assert!(text.contains("OPENCODE_TS_BIN"), "{text}");
    }

    // The Windows runner after `npm install -g`: its prefix holds the sh shim `jollicode` and `jollicode.cmd`, which
    // runs the package's `.exe`. Without `OPENCODE_TS_BIN` the service and standalone server start that `.exe`, or
    // the `.cmd` when it names none.
    #[test]
    fn without_the_variable_windows_finds_the_npm_shim_on_path() {
        let dir = opencode_util::temp::tempdir().unwrap();
        let prefix = dir.path();
        // The shim's `\` separators become the host's: what `cmd.exe` runs, not a `/` path.
        let exe = prefix.join(["node_modules", "@opencode", "cli", "bin", "jollicode.exe"].iter().collect::<PathBuf>());
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::write(&exe, "MZ").unwrap();
        std::fs::write(
            prefix.join("jollicode"),
            "#!/bin/sh\nexec \"$basedir/node_modules/@opencode/cli/bin/jollicode.exe\" \"$@\"\n",
        )
        .unwrap();
        std::fs::write(prefix.join("jollicode.cmd"), "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\"%dp0%\\node_modules\\@opencode\\cli\\bin\\jollicode.exe\"   %*\r\n").unwrap();
        let path = format!("C:\\Windows\\system32;{}", prefix.display());
        let var = |name: &str| match name {
            "PATH" => Some(path.clone().into()),
            "PATHEXT" => Some(".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC;.CPL".into()),
            _ => None,
        };
        let ts = |env: &Env| env.ts_with(var, true, None).program;
        assert_eq!(ts(&Env::default()), exe.as_os_str());
        std::fs::remove_file(&exe).unwrap();
        assert_eq!(ts(&Env::default()), prefix.join("jollicode.cmd").as_os_str());
        assert_eq!(ts(&missing_ts()), "/nonexistent/opencode-ts");
        assert_eq!(Env::default().ts_with(var, false, None).program, "jollicode");
        // Expected (the bundled layout): the binary beside the client wins over the shim on `PATH`, not over the variable.
        let bundled = || Some(PathBuf::from("C:\\oc\\jollicode.exe"));
        assert_eq!(Env::default().ts_with(var, true, bundled()).program, "C:\\oc\\jollicode.exe");
        assert_eq!(missing_ts().ts_with(var, true, bundled()).program, "/nonexistent/opencode-ts");
    }

    const OTHER: &str = "http://127.0.0.1:4097/api/info";

    // A registration of another channel whose service answers `replies` in order. The TS binary is
    // missing, so starting a service fails with "Failed to start server".
    async fn other_channel(replies: Vec<Reply>) -> Result<Connection, Error> {
        registered(9, replies).await.0
    }

    // `other_channel` for the process `pid`; also whether the registration is still there afterwards.
    async fn registered(pid: u32, replies: Vec<Reply>) -> (Result<Connection, Error>, bool) {
        let dir = opencode_util::temp::tempdir().unwrap();
        let paths = paths(dir.path());
        let file = paths.state.join("service-oc-x.json");
        std::fs::write(&file, format!(r#"{{"url":"http://127.0.0.1:4097","pid":{pid},"password":"p"}}"#)).unwrap();
        let server: Arc<dyn Transport> = Arc::new(Server::default().replies(OTHER, replies));
        (resolve(server, &paths, &missing_ts(), &options(None)).await, file.exists())
    }

    #[tokio::test]
    async fn a_starting_service_of_another_channel_is_waited_for() {
        let starting = Reply::json(503, HEALTH);
        let connection = other_channel(vec![starting.clone(), starting, Reply::json(200, HEALTH)]).await.unwrap();
        assert_eq!(connection.endpoint.url, "http://127.0.0.1:4097");
        assert!(matches!(connection.source, Source::Service { channel, .. } if channel == "oc-x"));
    }

    #[tokio::test]
    async fn a_failed_or_incompatible_service_of_another_channel_is_reported() {
        assert_eq!(message(other_channel(vec![Reply::json(500, HEALTH)]).await), "Background service failed to start");
        assert!(
            message(other_channel(vec![Reply::json(404, "")]).await)
                .starts_with("Background service uses an incompatible health protocol.")
        );
    }

    // Paused time: each probe times out at once. The registered process is this one, so it runs.
    #[tokio::test(start_paused = true)]
    async fn an_unresponsive_service_of_another_channel_is_reported() {
        let pid = std::process::id();
        let (result, kept) = registered(pid, vec![Reply::Hang]).await;
        assert_eq!(
            message(result),
            format!(
                "Background service at http://127.0.0.1:4097 (pid {pid}) is not responding. Stop it with `opencode service stop`, or pass --server."
            )
        );
        assert!(kept);
    }

    // A killed service leaves its registration. On Windows a closed localhost port is refused only after about 2 s,
    // so its probes time out as a hung service's do. Its pid no longer runs, so the registration is stale: as TS does,
    // it is removed and a service started.
    #[tokio::test(start_paused = true)]
    async fn an_unresponsive_registration_whose_process_is_gone_is_replaced() {
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .arg("--list")
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        child.wait().unwrap();
        let (result, kept) = registered(child.id(), vec![Reply::Hang]).await;
        let text = message(result);
        assert!(text.starts_with("Failed to start server: /nonexistent/opencode-ts: "), "{text}");
        assert!(!kept);
    }

    #[tokio::test]
    async fn standalone_runs_the_typescript_binary() {
        let standalone = Options { standalone: true, ..options(None) };
        let (result, _) = run(Server::default(), missing_ts(), standalone).await;
        assert!(message(result).starts_with("Failed to start standalone server: /nonexistent/opencode-ts: "));
        let fallback = Options { standalone_fallback: true, ..options(None) };
        let (result, _) = run(Server::default(), missing_ts(), fallback).await;
        assert!(message(result).starts_with("Failed to start standalone server: "));
    }

    #[tokio::test]
    async fn invalid_service_config_fails_resolve_while_server_and_standalone_ignore_it() {
        let dir = opencode_util::temp::tempdir().unwrap();
        let paths = paths(dir.path());
        let file = paths.config.join("service.json");
        let raw = r#"{"port":"4096"}"#;
        std::fs::write(&file, raw).unwrap();

        let server: Arc<dyn Transport> = Arc::new(Server::default().reply(INFO, Reply::json(200, HEALTH)));
        let err = resolve(server.clone(), &paths, &missing_ts(), &options(None)).await.unwrap_err();
        assert_eq!(err.tag, Some(service_config::INVALID_ERROR_TAG));
        assert!(err.message.contains(&format!("Invalid service config at {}", file.display())), "{}", err.message);
        assert!(err.message.contains(r#"["port"]"#), "{}", err.message);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), raw);

        // `--server` and `--standalone` do not read `service.json`.
        resolve(server.clone(), &paths, &missing_ts(), &options(Some(URL))).await.unwrap();
        let standalone = Options { standalone: true, ..options(None) };
        let err = resolve(server, &paths, &missing_ts(), &standalone).await.unwrap_err();
        assert_eq!(err.tag, None);
        assert!(err.message.starts_with("Failed to start standalone server: "), "{}", err.message);
    }
}
