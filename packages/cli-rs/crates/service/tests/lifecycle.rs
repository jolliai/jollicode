//! Service lifecycle tests share the TypeScript client's fake service and accelerated clock.
#![cfg(unix)]

use opencode_api::transport::{BoxFuture, Request, Reqwest, Response, Transport};
use opencode_local::{paths::Paths, registration};
use opencode_service::connect::{self, Connection, Env};
use opencode_service::contender::Delays;
use opencode_service::ensure::{self, Ensured, Options, Timing};
use opencode_service::stop::{self, Poll, Pty};
use opencode_service::ts_command::{TsCommand, write_script};
use opencode_service::{handoff, standalone};
use rustix::process::{Pid, Signal, kill_process, test_kill_process};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

fn fixture_script() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../client/test/fixture/service.ts")
}

fn bun() -> bool {
    let found =
        Command::new("bun").arg("--version").stdout(Stdio::null()).status().is_ok_and(|status| status.success());
    if !found {
        assert!(
            std::env::var_os("OPENCODE_RS_REQUIRE_TS").is_none(),
            "OPENCODE_RS_REQUIRE_TS is set, but skipped: bun is not on PATH"
        );
        eprintln!("skipped: bun is not on PATH");
    }
    found
}

fn fast() -> Timing {
    Timing {
        poll: Duration::from_millis(20),
        request: Duration::from_millis(100),
        delays: Delays { spawn: Duration::from_millis(200), max_spawn: Duration::from_millis(1_200) },
        deadline: Duration::from_millis(3_000),
        stop: Poll { interval: Duration::from_millis(5), attempts: 100 },
    }
}

// The exit code of a reaped child: `None` while it runs, `Some(None)` when a signal ended it.
type Exit = Arc<Mutex<Option<Option<i32>>>>;

struct Fixture {
    dir: opencode_util::temp::TempDir,
    registration: PathBuf,
    // Reaped by a thread each, as Bun reaps its children: the exit code once it exited.
    children: Vec<(u32, Exit)>,
    pids: Vec<u32>,
}

impl Fixture {
    fn new() -> Self {
        let dir = opencode_util::temp::tempdir().unwrap();
        let registration = dir.path().join("service.json");
        Self { dir, registration, children: Vec::new(), pids: Vec::new() }
    }

    fn command_for(&self, registration: &Path, mode: &str, args: &[&str]) -> Vec<OsString> {
        [OsString::from("bun"), fixture_script().into(), registration.into(), mode.into()]
            .into_iter()
            .chain(args.iter().map(OsString::from))
            .collect()
    }

    fn command(&self, mode: &str, args: &[&str]) -> Vec<OsString> {
        self.command_for(&self.registration, mode, args)
    }

    fn options(&self, command: Vec<OsString>) -> Options {
        Options {
            file: self.registration.clone(),
            state: self.dir.path().to_owned(),
            command,
            env: Vec::new(),
            version: None,
            timing: fast(),
            managed: false,
        }
    }

    fn spawn(&mut self, mode: &str, args: &[&str]) -> u32 {
        let command = self.command(mode, args);
        self.start(Command::new(&command[0]).args(&command[1..]))
    }

    // The service's parent execs `sleep`, which never reaps it, so SIGKILL leaves a zombie that
    // still answers `kill(pid, 0)`.
    fn spawn_unreaped(&mut self, mode: &str, args: &[&str]) -> u32 {
        let command = self.command(mode, args);
        self.start(Command::new("sh").args(["-c", "\"$@\" & exec sleep 60", "sh"]).args(&command))
    }

    fn start(&mut self, command: &mut Command) -> u32 {
        let mut child = command.stdout(Stdio::null()).spawn().unwrap();
        let pid = child.id();
        let exit = Arc::new(Mutex::new(None));
        let reaped = exit.clone();
        std::thread::spawn(move || {
            let code = child.wait().ok().and_then(|status| status.code());
            *reaped.lock().unwrap() = Some(code);
        });
        self.children.push((pid, exit));
        pid
    }

    fn exit(&self, pid: u32) -> Option<Option<Option<i32>>> {
        let (_, exit) = self.children.iter().find(|(child, _)| *child == pid)?;
        Some(*exit.lock().unwrap())
    }

    fn file(&self, suffix: &str) -> PathBuf {
        let mut name = self.registration.clone().into_os_string();
        name.push(suffix);
        PathBuf::from(name)
    }

    fn info(&self) -> serde_json::Value {
        serde_json::from_str(&std::fs::read_to_string(&self.registration).unwrap()).unwrap()
    }

    fn pid(&self) -> u32 {
        self.info()["pid"].as_u64().unwrap() as u32
    }

    fn starts(&self) -> Vec<u32> {
        std::fs::read_to_string(self.file(".starts"))
            .unwrap_or_default()
            .lines()
            .filter_map(|line| line.trim().parse().ok())
            .collect()
    }

    async fn wait_for_file(&self, file: &Path) {
        until(|| file.exists(), &format!("{}", file.display())).await;
    }

    async fn wait_for_starts(&self, count: usize) -> Vec<u32> {
        until(|| self.starts().len() >= count, "contenders").await;
        self.starts()
    }

    async fn release(&self, pid: u32, action: &str) {
        let file = self.file(&format!(".release-{pid}"));
        let mut temporary = file.clone().into_os_string();
        temporary.push(".tmp");
        std::fs::write(&temporary, action).unwrap();
        std::fs::rename(&temporary, &file).unwrap();
        if action == "fail" {
            until(|| !alive(pid), "exit").await;
        }
    }

    // The exit code of a process the fixture started, waiting for it.
    async fn exited(&mut self, pid: u32) -> Option<i32> {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(code) = self.exit(pid)? {
                return code;
            }
            assert!(Instant::now() < deadline, "process {pid} did not exit");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    fn running(&mut self, pid: u32) -> bool {
        match self.exit(pid) {
            Some(exit) => exit.is_none(),
            None => alive(pid),
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        // Detached contenders that never registered are in `.starts`.
        let pids: Vec<u32> = self
            .starts()
            .into_iter()
            .chain(self.pids.iter().copied())
            .chain(self.children.iter().map(|(pid, _)| *pid))
            .chain(std::fs::read_to_string(&self.registration).ok().and_then(|text| {
                serde_json::from_str::<serde_json::Value>(&text).ok()?["pid"].as_u64().map(|pid| pid as u32)
            }))
            .chain(named(self.dir.path()))
            .collect();
        for pid in &pids {
            signal(*pid, Signal::KILL);
        }
    }
}

// Processes whose command line names `dir`: contenders `ensure` started that no file recorded.
fn named(dir: &Path) -> Vec<u32> {
    let needle = dir.as_os_str().as_encoded_bytes();
    std::fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let pid: u32 = entry.file_name().to_str()?.parse().ok()?;
            let cmdline = std::fs::read(entry.path().join("cmdline")).ok()?;
            cmdline.windows(needle.len()).any(|window| window == needle).then_some(pid)
        })
        .collect()
}

fn signal(pid: u32, signal: Signal) {
    if let Some(pid) = Pid::from_raw(pid as i32) {
        let _ = kill_process(pid, signal);
    }
}

fn alive(pid: u32) -> bool {
    Pid::from_raw(pid as i32).is_some_and(|pid| test_kill_process(pid).is_ok())
}

async fn until(mut ready: impl FnMut() -> bool, what: &str) {
    for _ in 0..600 {
        if ready() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("timed out waiting for {what}");
}

fn transport() -> Arc<dyn Transport> {
    Arc::new(Reqwest::default())
}

async fn run(options: &Options) -> Result<Ensured, ensure::Error> {
    ensure::ensure(transport(), options, &mut |_| {}).await
}

async fn run_counting(options: &Options) -> (Result<Ensured, ensure::Error>, usize) {
    let (result, reasons) = run_reasons(options).await;
    (result, reasons.len())
}

async fn run_reasons(options: &Options) -> (Result<Ensured, ensure::Error>, Vec<ensure::Reason>) {
    let mut reasons = Vec::new();
    let result = ensure::ensure(transport(), options, &mut |reason| reasons.push(reason)).await;
    (result, reasons)
}

async fn status(url: &str) -> serde_json::Value {
    let request = opencode_api::transport::http_client()
        .get(format!("{}/api/info", url.trim_end_matches('/')))
        .basic_auth("opencode", Some("private"))
        .timeout(Duration::from_secs(1));
    opencode_api::transport::fetch(request).await.unwrap().json().await.unwrap()
}

macro_rules! needs_bun {
    () => {
        if !bun() {
            return;
        }
    };
}

#[tokio::test(flavor = "multi_thread")]
async fn a_concurrent_start_cannot_invalidate_a_resolved_endpoint() {
    needs_bun!();
    let mut fixture = Fixture::new();
    fixture.spawn("modern", &[]);
    fixture.wait_for_file(&fixture.registration).await;
    let original = fixture.info();
    let first_options = fixture.options(Vec::new());
    let first = tokio::spawn(async move { run_counting(&first_options).await });
    fixture.wait_for_file(&fixture.file(".first-request")).await;
    let resolved = run(&fixture.options(Vec::new())).await.unwrap();
    assert_eq!(resolved.service.endpoint.url, original["url"]);
    std::fs::write(fixture.file(".release"), "").unwrap();
    let (first, starts) = first.await.unwrap();
    first.unwrap();
    assert_eq!(starts, 0);
    assert_eq!(fixture.info(), original);
}

#[tokio::test(flavor = "multi_thread")]
async fn reuses_a_registered_service() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let existing = fixture.spawn("compatible", &[]);
    fixture.wait_for_file(&fixture.registration).await;
    let (endpoint, starts) = run_counting(&fixture.options(Vec::new())).await;
    assert_eq!(endpoint.unwrap().service.endpoint.url, fixture.info()["url"]);
    assert_eq!(starts, 0);
    assert!(fixture.running(existing));
}

#[tokio::test(flavor = "multi_thread")]
async fn replaces_a_service_of_another_version_when_a_version_is_required() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let existing = fixture.spawn("incompatible", &[]);
    fixture.wait_for_file(&fixture.registration).await;
    let mut options = fixture.options(fixture.command("delayed-compatible", &["10"]));
    options.version = Some("2.1.0-next.1".to_owned());
    let (ensured, reasons) = run_reasons(&options).await;
    let ensured = ensured.unwrap();
    fixture.pids.push(ensured.service.registration.pid);
    fixture.exited(existing).await;
    assert_eq!(ensured.service.version.as_deref(), Some("2.1.0-next.1"));
    assert_eq!(ensured.service.endpoint.url, fixture.info()["url"]);
    assert_eq!(reasons, [ensure::Reason::VersionMismatch { previous: Some("1.9.0".to_owned()) }]);
}

// JOLLI: a version mismatch never hands a service to the other side of the managed launcher boundary.
#[tokio::test(flavor = "multi_thread")]
async fn neither_side_of_the_managed_launcher_boundary_replaces_the_other_s_service() {
    needs_bun!();
    for (mode, managed) in [("managed", false), ("incompatible", true)] {
        let mut fixture = Fixture::new();
        let existing = fixture.spawn(mode, &[]);
        fixture.wait_for_file(&fixture.registration).await;
        let before = std::fs::read_to_string(&fixture.registration).unwrap();
        let mut options = fixture.options(fixture.command("delayed-compatible", &["10"]));
        options.version = Some("2.1.0-next.1".to_owned());
        options.managed = managed;
        let error = run(&options).await.unwrap_err();
        assert!(error.0.contains("managed launcher"), "{mode}: {}", error.0);
        assert_eq!(std::fs::read_to_string(&fixture.registration).unwrap(), before, "{mode}");
        assert!(fixture.running(existing), "{mode}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_required_version_reuses_its_service_and_takes_what_it_started() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let existing = fixture.spawn("compatible", &[]);
    fixture.wait_for_file(&fixture.registration).await;
    let mut options = fixture.options(fixture.command("delayed-compatible", &["10"]));
    options.version = Some("2.1.0-next.1".to_owned());
    let (ensured, reasons) = run_reasons(&options).await;
    assert_eq!(ensured.unwrap().service.registration.pid, existing);
    assert!(reasons.is_empty() && fixture.starts().is_empty());
    assert!(fixture.running(existing));
    options.version = Some("3.0.0".to_owned());
    let (ensured, reasons) = run_reasons(&options).await;
    let ensured = ensured.unwrap();
    fixture.pids.push(ensured.service.registration.pid);
    assert_eq!(ensured.service.version.as_deref(), Some("2.1.0-next.1"));
    assert_ne!(ensured.service.registration.pid, existing);
    assert_eq!(reasons.len(), 1);
}

// TS replaces a service of another version (`replaces an incompatible registered service`,
// `signals an incompatible service before starting its replacement`). Without a required version, Rust uses it.
#[tokio::test(flavor = "multi_thread")]
async fn uses_a_service_of_another_version_and_leaves_it_running() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let existing = fixture.spawn("incompatible", &[]);
    fixture.wait_for_file(&fixture.registration).await;
    let (ensured, starts) = run_counting(&fixture.options(fixture.command("delayed-compatible", &["10"]))).await;
    let ensured = ensured.unwrap();
    assert_eq!(ensured.service.version.as_deref(), Some("1.9.0"));
    assert_eq!(starts, 0);
    assert!(fixture.starts().is_empty());
    assert!(fixture.running(existing));
}

#[tokio::test(flavor = "multi_thread")]
async fn adds_configured_environment_variables_when_starting_a_service() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let mut options = fixture.options(fixture.command("environment", &[]));
    options.env = vec![("OPENCODE_SERVICE_ENV_TEST".to_owned(), "configured".to_owned())];
    let ensured = run(&options).await.unwrap();
    fixture.pids.push(fixture.pid());
    assert_eq!(ensured.service.endpoint.url, fixture.info()["url"]);
    assert_eq!(std::fs::read_to_string(fixture.file(".environment")).unwrap(), "configured");
    assert_eq!(std::fs::read_to_string(fixture.file(".handoff")).unwrap(), "null");
}

#[tokio::test(flavor = "multi_thread")]
async fn waits_for_a_registered_service_to_finish_starting() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let process = fixture.spawn("starting", &[]);
    fixture.wait_for_file(&fixture.registration).await;
    let options = fixture.options(Vec::new());
    let result = tokio::spawn(async move { run(&options).await });
    fixture.wait_for_file(&fixture.file(".status-request")).await;
    assert!(fixture.running(process));
    std::fs::write(fixture.file(".release"), "").unwrap();
    assert_eq!(result.await.unwrap().unwrap().service.endpoint.url, fixture.info()["url"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn recovers_when_the_starting_service_it_waits_for_is_stopped() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let starting = fixture.spawn("starting", &[]);
    fixture.wait_for_file(&fixture.registration).await;
    let options = fixture.options(fixture.command("delayed", &["10"]));
    let result = tokio::spawn(async move { run(&options).await });
    fixture.wait_for_file(&fixture.file(".status-request")).await;
    stop::stop(transport(), &fixture.registration, Pty::Clear, fast().stop).await.unwrap();
    let ensured = result.await.unwrap().unwrap();
    let replacement = fixture.pid();
    fixture.pids.push(replacement);
    assert_eq!(fixture.exited(starting).await, Some(0));
    assert_ne!(replacement, starting);
    assert_eq!(ensured.service.endpoint.url, fixture.info()["url"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn starts_a_service_when_the_registration_names_a_dead_process() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let crashed = fixture.spawn("graceful", &[]);
    fixture.wait_for_file(&fixture.registration).await;
    signal(crashed, Signal::KILL);
    fixture.exited(crashed).await;
    let (ensured, starts) = run_counting(&fixture.options(fixture.command("delayed", &["10"]))).await;
    let replacement = fixture.pid();
    fixture.pids.push(replacement);
    assert_ne!(replacement, crashed);
    assert_eq!(ensured.unwrap().service.endpoint.url, fixture.info()["url"]);
    assert_eq!(starts, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn reports_a_failed_registered_service_without_spawning() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let process = fixture.spawn("failed-owner", &[]);
    fixture.wait_for_file(&fixture.registration).await;
    let error = run(&fixture.options(Vec::new())).await.unwrap_err();
    assert_eq!(error.to_string(), "Background service failed to start");
    assert!(fixture.running(process));
}

// TS stops an unresponsive service and starts another
// (`evicts an unresponsive registered service before starting its replacement`). Rust did not
// start it, so it leaves it running and says so.
#[tokio::test(flavor = "multi_thread")]
async fn leaves_an_unresponsive_service_it_did_not_start_running() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let existing = fixture.spawn("hanging", &[]);
    fixture.wait_for_file(&fixture.registration).await;
    let error = run(&fixture.options(fixture.command("delayed", &["10"]))).await.unwrap_err().to_string();
    assert!(error.contains("is not responding"), "{error}");
    assert!(error.contains(&format!("(pid {existing})")), "{error}");
    // The fake service logs a request after it arrives; the third may still be on its way.
    let requests = || std::fs::read_to_string(fixture.file(".requests")).unwrap_or_default().lines().count();
    until(|| requests() >= 3, "three requests").await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(requests(), 3);
    assert!(fixture.running(existing));
    assert!(fixture.registration.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn timeout_recovery_discards_a_pinned_registration_without_signalling_a_reused_pid() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let other = fixture.spawn("hanging", &[]);
    fixture.wait_for_file(&fixture.registration).await;
    let mut info = fixture.info();
    info["gatewayPinned"] = true.into();
    let mut options = fixture.options(fixture.command("environment", &[]));
    // The first two timeouts must not start a contender even when the spawn delay has elapsed.
    options.timing.delays = Delays { spawn: Duration::ZERO, max_spawn: Duration::ZERO };
    std::fs::write(&fixture.registration, info.to_string()).unwrap();
    let (result, starts) = run_counting(&options).await;
    assert_eq!(starts, 0);
    let error = result.unwrap_err().to_string();
    assert!(error.contains("Desktop gateway pin"), "{error}");
    assert_eq!(fixture.info(), info);

    info["processIdentity"] = "previous start".into();
    std::fs::write(&fixture.registration, info.to_string()).unwrap();
    let handoff = handoff::sidecar(&fixture.registration);
    std::fs::write(&handoff, "stale").unwrap();
    options.managed = true;
    let (result, starts) = run_counting(&options).await;
    assert_eq!(starts, 0);
    let error = result.unwrap_err().to_string();
    assert!(error.contains("was not started by the managed"), "{error}");
    assert_eq!(fixture.info(), info);
    assert_eq!(std::fs::read_to_string(&handoff).unwrap(), "stale");
    assert!(fixture.starts().is_empty());

    options.managed = false;
    // A discarded registration must not make the next round wait for the incumbent's spawn delay.
    options.timing.delays = Delays { spawn: options.timing.deadline, max_spawn: options.timing.deadline };
    let ensured = run(&options).await.unwrap();
    assert_ne!(ensured.service.registration.pid, other);
    assert!(fixture.running(other));
    assert!(!fixture.file(".signal").exists());
    assert!(!handoff.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn discarding_an_exited_pin_owner_preserves_the_successors_ticket_and_registration() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let successor = fixture.spawn("pinned", &[]);
    fixture.wait_for_file(&fixture.registration).await;
    let current = fixture.info();
    // Even if every other field matches, the old start identity belongs to a previous owner of the PID.
    let mut old = registration::read(&fixture.registration).unwrap();
    old.process_identity = Some("previous start".to_owned());
    let handoff = handoff::sidecar(&fixture.registration);
    std::fs::write(&handoff, "successor ticket").unwrap();

    stop::discard_exited(&fixture.registration, &old, false).await.unwrap();
    assert_eq!(std::fs::read_to_string(&handoff).unwrap(), "successor ticket");
    assert_eq!(fixture.info(), current);
    assert!(fixture.running(successor));
    assert!(!fixture.file(".signal").exists());
}

#[tokio::test]
async fn an_unverified_pinned_owner_blocks_recovery_only_until_a_successor_is_registered() {
    let dir = opencode_util::temp::tempdir().unwrap();
    let file = dir.path().join("service.json");
    let text = format!(r#"{{"url":"http://localhost","pid":{},"gatewayPinned":true}}"#, std::process::id());
    let old = registration::Registration::parse(&text).unwrap();
    let ticket = handoff::sidecar(&file);
    std::fs::write(&ticket, "keep").unwrap();
    assert!(matches!(stop::discard_exited(&file, &old, false).await, Err(stop::Error::Refused(_))));
    std::fs::write(&file, &text).unwrap();
    assert!(matches!(stop::discard_exited(&file, &old, false).await, Err(stop::Error::Refused(_))));

    for (managed, pinned) in [(true, true), (false, false)] {
        let mut next = old.clone();
        next.managed = managed;
        next.gateway_pinned = pinned;
        std::fs::write(&file, serde_json::to_vec(&next).unwrap()).unwrap();
        stop::discard_exited(&file, &old, false).await.unwrap();
        assert_eq!(registration::read(&file), Some(next));
        assert_eq!(std::fs::read_to_string(&ticket).unwrap(), "keep");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn pinned_timeout_recovery_reports_a_registration_removal_failure_without_retrying() {
    use std::os::unix::fs::PermissionsExt;

    needs_bun!();
    // Root bypasses directory permissions. The unit test also exercises the error without chmod.
    if rustix::process::geteuid().is_root() {
        return;
    }
    let mut fixture = Fixture::new();
    let other = fixture.spawn("hanging", &[]);
    fixture.wait_for_file(&fixture.registration).await;
    let mut info = fixture.info();
    info["gatewayPinned"] = true.into();
    info["processIdentity"] = "previous start".into();
    std::fs::write(&fixture.registration, info.to_string()).unwrap();
    let requests = fixture.file(".requests");
    std::fs::write(&requests, "").unwrap();
    let options = fixture.options(fixture.command("environment", &[]));
    let dir = fixture.dir.path();
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o500)).unwrap();
    let (result, starts) = run_counting(&options).await;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    let error = result.unwrap_err().to_string();
    assert!(error.contains("remove the previous service registration"), "{error}");
    let count = || std::fs::read_to_string(&requests).unwrap().lines().count();
    until(|| count() >= 3, "three requests").await;
    assert_eq!(count(), 3);
    assert_eq!(starts, 0);
    assert_eq!(fixture.info(), info);
    assert!(fixture.running(other));
}

#[tokio::test]
async fn a_directory_or_missing_ticket_does_not_block_pinned_recovery() {
    let dir = opencode_util::temp::tempdir().unwrap();
    let file = dir.path().join("service.json");
    let text = format!(
        r#"{{"url":"http://localhost","pid":{},"gatewayPinned":true,"processIdentity":"previous"}}"#,
        std::process::id()
    );
    let old = registration::Registration::parse(&text).unwrap();
    std::fs::write(&file, &text).unwrap();
    let ticket = handoff::sidecar(&file);
    std::fs::create_dir(&ticket).unwrap();
    stop::discard_exited(&file, &old, false).await.unwrap();
    assert!(!file.exists());
    assert!(ticket.is_dir());

    std::fs::remove_dir(&ticket).unwrap();
    std::fs::write(&file, &text).unwrap();
    stop::discard_exited(&file, &old, false).await.unwrap();
    assert!(!file.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_refuses_a_fresh_registration_with_a_different_start_identity() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let other = fixture.spawn("compatible", &[]);
    fixture.wait_for_file(&fixture.registration).await;
    let mut info = fixture.info();
    info["processIdentity"] = "previous start".into();
    std::fs::write(&fixture.registration, info.to_string()).unwrap();
    let handoff = handoff::sidecar(&fixture.registration);
    std::fs::write(&handoff, "keep").unwrap();

    let result = stop::stop(transport(), &fixture.registration, Pty::Clear, fast().stop).await;
    assert!(matches!(result, Err(stop::Error::NotTheServer { pid, .. }) if pid == other));
    assert!(fixture.running(other));
    assert!(!fixture.file(".signal").exists());
    assert_eq!(fixture.info(), info);
    assert_eq!(std::fs::read_to_string(handoff).unwrap(), "keep");
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_signals_an_unresponsive_registered_service() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let process = fixture.spawn("hanging", &[]);
    fixture.wait_for_file(&fixture.registration).await;
    stop::stop(transport(), &fixture.registration, Pty::Clear, Poll::default()).await.unwrap();
    fixture.exited(process).await;
    assert_eq!(std::fs::read_to_string(fixture.file(".signal")).unwrap(), "SIGTERM");
    assert!(!fixture.registration.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_escalates_when_the_registration_disappears_before_the_process_exits() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let existing = fixture.spawn("lingering", &["5000"]);
    fixture.wait_for_file(&fixture.registration).await;
    let pid = fixture.pid();
    stop::stop(transport(), &fixture.registration, Pty::Clear, fast().stop).await.unwrap();
    assert_eq!(std::fs::read_to_string(fixture.file(".signal")).unwrap(), "SIGTERM");
    fixture.exited(existing).await;
    assert!(!alive(pid));
    assert!(!fixture.registration.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_fails_when_the_process_survives_sigkill() {
    needs_bun!();
    let mut fixture = Fixture::new();
    fixture.spawn_unreaped("lingering", &["60000"]);
    fixture.wait_for_file(&fixture.registration).await;
    let pid = fixture.pid();
    let error = stop::stop(transport(), &fixture.registration, Pty::Clear, fast().stop).await.unwrap_err();
    assert_eq!(error.to_string(), format!("Server process {pid} is still running"));
    assert_eq!(std::fs::read_to_string(fixture.file(".signal")).unwrap(), "SIGTERM");
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_waits_for_the_original_process_while_preserving_a_newly_registered_successor() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let existing = fixture.spawn("lingering", &["15000"]);
    fixture.wait_for_file(&fixture.registration).await;
    let original = fixture.info();
    let file = fixture.registration.clone();
    // Default timing keeps the grace period open long enough for the successor to register first.
    let stopping = tokio::spawn(async move { stop::stop(transport(), &file, Pty::Clear, Poll::default()).await });
    fixture.wait_for_file(&fixture.file(".unregistered")).await;
    let successor = fixture.spawn("graceful", &[]);
    fixture.wait_for_file(&fixture.registration).await;
    let replacement = fixture.info();
    assert!(fixture.running(existing));
    assert_eq!(replacement["pid"], successor);
    stopping.await.unwrap().unwrap();
    assert!(!alive(original["pid"].as_u64().unwrap() as u32));
    assert_eq!(fixture.info(), replacement);
    assert_eq!(status(replacement["url"].as_str().unwrap()).await["pid"], successor);
    assert!(fixture.running(successor));
}

// A stale registration can point at an unrelated process. Never signal it.
#[tokio::test(flavor = "multi_thread")]
async fn stop_refuses_a_registered_pid_that_another_process_reused() {
    let fixture = Fixture::new();
    let mut other = Command::new("sleep").arg("600").spawn().unwrap();
    std::fs::write(&fixture.registration, format!(r#"{{"url":"http://127.0.0.1:1","pid":{}}}"#, other.id())).unwrap();
    // The server registers after it starts; this file predates the process.
    let file = std::fs::File::options().write(true).open(&fixture.registration).unwrap();
    file.set_modified(std::time::SystemTime::now() - Duration::from_secs(3600)).unwrap();
    let error = stop::stop(transport(), &fixture.registration, Pty::Clear, fast().stop).await.unwrap_err();
    assert!(other.try_wait().unwrap().is_none(), "the other process was signalled");
    assert!(error.to_string().contains("is not the OpenCode server"), "{error}");
    assert!(fixture.registration.exists());
    other.kill().unwrap();
    other.wait().unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn waits_for_a_slow_winner_while_bounding_lock_probes() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let ensured = run(&fixture.options(fixture.command("coordinated", &[]))).await.unwrap();
    fixture.pids.push(fixture.pid());
    assert_eq!(ensured.service.endpoint.url, fixture.info()["url"]);
    assert_eq!(fixture.starts().len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn waits_for_a_live_contender_when_another_contender_fails() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let ensured = run(&fixture.options(fixture.command("coordinated-failed-loser", &["300"]))).await.unwrap();
    fixture.pids.push(fixture.pid());
    assert_eq!(ensured.service.endpoint.url, fixture.info()["url"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn reports_a_contender_that_fails_to_start() {
    needs_bun!();
    let fixture = Fixture::new();
    let error = run(&fixture.options(fixture.command("failed", &[]))).await.unwrap_err().to_string();
    assert!(error.contains("Server process exited with code 1"), "{error}");
}

#[tokio::test(flavor = "multi_thread")]
async fn reports_a_missing_typescript_binary_at_once() {
    let fixture = Fixture::new();
    let error = run(&fixture.options(vec!["/nonexistent/opencode".into()])).await.unwrap_err().to_string();
    assert!(error.starts_with("Failed to start server: /nonexistent/opencode: "), "{error}");
    assert!(error.contains("OPENCODE_TS_BIN"), "{error}");
}

#[tokio::test(flavor = "multi_thread")]
async fn reports_overlapping_contender_failures_without_recruiting_replacements() {
    needs_bun!();
    let fixture = Fixture::new();
    let started = Instant::now();
    let options = fixture.options(fixture.command("controlled", &[]));
    let pending = tokio::spawn(async move { run(&options).await });
    let starts = fixture.wait_for_starts(2).await;
    fixture.release(starts[0], "fail").await;
    // Let ensure see the exit across two spawn windows before the survivor exits.
    tokio::time::sleep(Duration::from_millis(450)).await;
    // Distinguish the second failure from the first, whose diagnostics must win.
    signal(starts[1], Signal::KILL);
    let error = pending.await.unwrap().unwrap_err().to_string();
    assert!(started.elapsed() < Duration::from_secs(3));
    assert!(error.contains("Server process exited with code 23"), "{error}");
    assert!(error.contains("storage initialization denied"), "{error}");
    assert_eq!(fixture.starts().len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn retains_a_contender_failure_until_the_deadline_while_its_survivor_stalls() {
    needs_bun!();
    let fixture = Fixture::new();
    let started = Instant::now();
    let options = fixture.options(fixture.command("controlled", &[]));
    let pending = tokio::spawn(async move { run(&options).await });
    let starts = fixture.wait_for_starts(2).await;
    fixture.release(starts[0], "fail").await;
    let error = pending.await.unwrap().unwrap_err().to_string();
    assert!(started.elapsed() >= Duration::from_secs(3));
    assert!(error.contains("Server process exited with code 23"), "{error}");
    assert!(error.contains("storage initialization denied"), "{error}");
    assert_eq!(fixture.starts().len(), 2);
    assert!(alive(starts[1]));
}

#[tokio::test(flavor = "multi_thread")]
async fn accepts_a_surviving_contender_after_a_failure_without_recruiting_replacements() {
    needs_bun!();
    let fixture = Fixture::new();
    let options = fixture.options(fixture.command("controlled", &[]));
    let pending = tokio::spawn(async move { run(&options).await });
    let starts = fixture.wait_for_starts(2).await;
    fixture.release(starts[0], "fail").await;
    tokio::time::sleep(Duration::from_millis(450)).await;
    fixture.release(starts[1], "ready").await;
    let ensured = pending.await.unwrap().unwrap();
    assert_eq!(ensured.service.endpoint.url, fixture.info()["url"]);
    assert_eq!(fixture.pid(), starts[1]);
    assert_eq!(fixture.starts().len(), 2);
}

// The one service Rust stops on its own: an unresponsive contender this call started.
#[tokio::test(flavor = "multi_thread")]
async fn recovers_when_its_own_unresponsive_contender_is_evicted_after_a_prior_failure() {
    needs_bun!();
    let fixture = Fixture::new();
    let options = fixture.options(fixture.command("controlled", &[]));
    let pending = tokio::spawn(async move { run(&options).await });
    let starts = fixture.wait_for_starts(2).await;
    fixture.release(starts[1], "hang").await;
    fixture.wait_for_file(&fixture.registration).await;
    fixture.release(starts[0], "fail").await;
    let starts = fixture.wait_for_starts(3).await;
    fixture.release(starts[2], "ready").await;
    let ensured = pending.await.unwrap().unwrap();
    assert_eq!(ensured.service.endpoint.url, fixture.info()["url"]);
    assert_eq!(fixture.pid(), starts[2]);
    assert!(!alive(starts[1]));
}

#[tokio::test(flavor = "multi_thread")]
async fn reports_a_bounded_contender_stderr_tail() {
    needs_bun!();
    let fixture = Fixture::new();
    let error = run(&fixture.options(fixture.command("stderr-failed", &[]))).await.unwrap_err().to_string();
    assert!(error.contains("actionable startup failure"), "{error}");
    assert!(error.len() < 9_000);
}

#[tokio::test(flavor = "multi_thread")]
async fn reports_a_contender_terminated_by_a_signal() {
    needs_bun!();
    let fixture = Fixture::new();
    let error = run(&fixture.options(fixture.command("signal", &[]))).await.unwrap_err().to_string();
    assert!(
        error.starts_with("Server process terminated by SIGKILL")
            || error.starts_with("Server process exited with code"),
        "{error}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn reports_a_slow_contender_that_eventually_fails() {
    needs_bun!();
    let fixture = Fixture::new();
    let error = run(&fixture.options(fixture.command("delayed-failed", &["500"]))).await.unwrap_err().to_string();
    assert!(error.contains("Server process exited with code 1"), "{error}");
}

// TS replaces an incompatible owner that appears during startup. Rust uses it.
#[tokio::test(flavor = "multi_thread")]
async fn uses_an_owner_of_another_version_that_appears_during_startup() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let options = fixture.options(fixture.command("delayed", &["500"]));
    let starting = tokio::spawn(async move { run(&options).await });
    fixture.wait_for_file(&fixture.file(".starts")).await;
    let old = fixture.spawn("old", &[]);
    let ensured = starting.await.unwrap().unwrap();
    assert!(fixture.running(old));
    let pid = ensured.service.registration.pid;
    fixture.pids.push(pid);
    assert!(pid == old || ensured.service.version.as_deref() == Some("test"), "{ensured:?}");
}

// The TS binary registers under its own build channel. A contender that writes another file in
// the state directory is found there.
#[tokio::test(flavor = "multi_thread")]
async fn finds_a_started_service_registered_under_another_channel() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let other = fixture.dir.path().join("service-other.json");
    let options =
        Options { timing: one_contender(), ..fixture.options(fixture.command_for(&other, "environment", &[])) };
    let ensured = run(&options).await.unwrap();
    fixture.pids.push(ensured.service.registration.pid);
    assert_eq!(ensured.file, other);
    assert!(!fixture.registration.exists());
    assert_eq!(status(&ensured.service.endpoint.url).await["pid"], ensured.service.registration.pid);
}

// This fake binary registers in `oc-y`, beside the client's default channel.
fn channel_build(fixture: &Fixture, mode: &str) -> (Options, PathBuf, PathBuf) {
    let root = fixture.dir.path();
    let other = root.join("service-oc-y.json");
    let spawns = root.join("spawns");
    let program = root.join("opencode-ts");
    write_script(
        &program,
        &format!(
            "#!/bin/sh\necho $$ >> {}\nexec bun {} {} {mode}\n",
            spawns.display(),
            fixture_script().display(),
            other.display()
        ),
    );
    let ts = TsCommand::from_vars(|name| (name == TsCommand::VAR).then(|| program.clone().into()));
    let mut options = Options::new(fixture.registration.clone(), root.to_owned(), &ts);
    options.timing = one_contender();
    (options, other, spawns)
}

// A round without an answer past a spawn delay starts a second contender by design (a stall probe): a probe that times
// out, or nothing registered yet. Under load a probe stalls past `fast`'s 100 ms (a stall of a second took every copy
// at once) and a contender registers after its 200 ms, at times after a second. The cases of another channel count
// contenders to test the answer they get, and their fixture takes no lock, so a second one breaks the first's
// registration. A probe waits until the deadline, and a contender gets two seconds to register.
fn one_contender() -> Timing {
    let deadline = Duration::from_secs(10);
    let delays = Delays { spawn: Duration::from_secs(2), max_spawn: Duration::from_secs(2) };
    Timing { request: deadline, delays, deadline, ..fast() }
}

fn spawned(spawns: &Path) -> usize {
    std::fs::read_to_string(spawns).unwrap_or_default().lines().count()
}

#[tokio::test(flavor = "multi_thread")]
async fn waits_for_its_starting_service_registered_under_another_channel() {
    needs_bun!();
    let fixture = Fixture::new();
    let (options, other, spawns) = channel_build(&fixture, "starting");
    let spawn = options.timing.delays.spawn;
    let pending = tokio::spawn(async move { run(&options).await });
    let status = PathBuf::from(format!("{}.status-request", other.display()));
    fixture.wait_for_file(&status).await;
    // Past two spawn delays while the service answers 503.
    tokio::time::sleep(spawn * 2).await;
    std::fs::write(format!("{}.release", other.display()), "").unwrap();
    let ensured = pending.await.unwrap().unwrap();
    assert_eq!(ensured.file, other);
    assert_eq!(spawned(&spawns), 1, "a second contender was started");
}

#[tokio::test(flavor = "multi_thread")]
async fn reports_its_failed_service_registered_under_another_channel_at_once() {
    needs_bun!();
    let fixture = Fixture::new();
    let (options, other, spawns) = channel_build(&fixture, "failed-owner");
    let started = Instant::now();
    let error = run(&options).await.unwrap_err().to_string();
    assert_eq!(error, "Background service failed to start");
    assert!(started.elapsed() < fast().deadline, "{:?}", started.elapsed());
    assert_eq!(spawned(&spawns), 1, "a second contender was started");
    let pid: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&other).unwrap()).unwrap();
    assert!(alive(pid["pid"].as_u64().unwrap() as u32));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restart_hands_persistent_terminals_to_the_next_service() {
    needs_bun!();
    let mut fixture = Fixture::new();
    let old = fixture.spawn("handoff", &[]);
    fixture.wait_for_file(&fixture.registration).await;
    stop::stop(transport(), &fixture.registration, Pty::Handoff, fast().stop).await.unwrap();
    fixture.exited(old).await;
    let prepared: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(fixture.file(".prepared")).unwrap()).unwrap();
    assert!(handoff::sidecar(&fixture.registration).exists());
    let ensured = run(&fixture.options(fixture.command("environment", &[]))).await.unwrap();
    fixture.pids.push(ensured.service.registration.pid);
    let adopted: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(fixture.file(".handoff")).unwrap()).unwrap();
    assert_eq!(adopted, prepared);
    // In use by a service it was not published for: cleared.
    assert!(!handoff::sidecar(&fixture.registration).exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_preserves_the_successors_terminals_when_registration_changes_hands() {
    needs_bun!();
    const HANDOFF: &str = "/api/experimental/persistent-pty/handoff";
    const SHUTDOWN: &str = "/api/experimental/persistent-pty/shutdown";
    const SUCCESSOR_HANDOFF: &str = "successor's handoff record";

    struct ReplaceRegistration {
        transport: Arc<dyn Transport>,
        file: PathBuf,
        successor: registration::Registration,
        after_response: Option<&'static str>,
        requests: Mutex<Vec<String>>,
    }

    impl ReplaceRegistration {
        fn replace(&self) {
            std::fs::write(&self.file, serde_json::to_vec(&self.successor).unwrap()).unwrap();
            std::fs::write(handoff::sidecar(&self.file), SUCCESSOR_HANDOFF).unwrap();
        }
    }

    impl Transport for ReplaceRegistration {
        fn send(&self, request: Request) -> BoxFuture<'_, Result<Response, String>> {
            Box::pin(async move {
                let path = request.url.path().to_owned();
                if path == HANDOFF || path == SHUTDOWN {
                    self.requests.lock().unwrap().push(path.clone());
                }
                let response = self.transport.send(request).await;
                if self.after_response == Some(path.as_str()) {
                    self.replace();
                }
                response
            })
        }
    }

    for (mode, pty, after_response, expected) in [
        ("handoff", Pty::Handoff, None, &[][..]),
        ("handoff", Pty::Clear, None, &[][..]),
        ("handoff", Pty::Handoff, Some(HANDOFF), &[HANDOFF][..]),
        ("handoff-broken", Pty::Handoff, Some(HANDOFF), &[HANDOFF][..]),
        ("handoff-broken", Pty::Handoff, Some(SHUTDOWN), &[HANDOFF, SHUTDOWN][..]),
    ] {
        let mut fixture = Fixture::new();
        let old = fixture.spawn(mode, &[]);
        fixture.wait_for_file(&fixture.registration).await;
        let original = registration::read(&fixture.registration).unwrap();
        let mut successor = Fixture::new();
        let next = successor.spawn("compatible", &[]);
        successor.wait_for_file(&successor.registration).await;
        let transport = Arc::new(ReplaceRegistration {
            transport: transport(),
            file: fixture.registration.clone(),
            successor: registration::read(&successor.registration).unwrap(),
            after_response,
            requests: Mutex::new(Vec::new()),
        });
        if after_response.is_none() {
            transport.replace();
        }
        stop::stop_registered(transport.clone(), &fixture.registration, Some(&original), pty, fast().stop)
            .await
            .unwrap();
        assert_eq!(*transport.requests.lock().unwrap(), expected, "{mode} {pty:?} {after_response:?}");
        assert_eq!(std::fs::read_to_string(handoff::sidecar(&fixture.registration)).unwrap(), SUCCESSOR_HANDOFF);
        assert_eq!(registration::read(&fixture.registration).as_ref(), Some(&transport.successor));
        assert!(fixture.running(old));
        assert!(successor.running(next));
    }
}

const STANDALONE: &str = r#"
const server = Bun.serve({ port: 0, fetch: () => new Response("ok") })
await Bun.write(process.argv[1], process.env.OPENCODE_PASSWORD ?? "")
console.log(JSON.stringify({ url: server.url.toString() }))
for await (const _ of process.stdin.stream()) {}
process.exit(0)
"#;

#[tokio::test(flavor = "multi_thread")]
async fn a_standalone_server_reports_its_url_and_ends_with_its_lease() {
    needs_bun!();
    let dir = opencode_util::temp::tempdir().unwrap();
    let record = dir.path().join("password");
    let command: Vec<OsString> = vec!["bun".into(), "-e".into(), STANDALONE.into(), record.clone().into()];
    let server = standalone::start(&command, dir.path(), false).await.unwrap();
    assert!(server.endpoint.url.starts_with("http://"), "{:?}", server.endpoint);
    let password = std::fs::read_to_string(&record).unwrap();
    assert_eq!(password.len(), 43);
    assert_eq!(server.endpoint.auth, Some(opencode_api::client::Auth::password(password)));
    let pid = server.pid;
    drop(server);
    until(|| !alive(pid), "standalone exit").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_standalone_server_that_exits_early_is_an_error() {
    let dir = opencode_util::temp::tempdir().unwrap();
    let error = standalone::start(&["true".into()], dir.path(), false).await.unwrap_err();
    assert_eq!(error.to_string(), "Standalone server exited before reporting readiness");
}

// `connect::resolve` on private XDG directories: the fixture registers under the channel `oc-x`.
struct Channel {
    fixture: Fixture,
    paths: Paths,
}

impl Channel {
    fn new() -> Self {
        let mut fixture = Fixture::new();
        let root = fixture.dir.path().to_owned();
        let paths = Paths::from_vars(|name| match name {
            "HOME" => Some(root.clone().into()),
            "XDG_STATE_HOME" => Some(root.join("xdg/state").into()),
            "XDG_CONFIG_HOME" => Some(root.join("xdg/config").into()),
            "XDG_DATA_HOME" => Some(root.join("xdg/data").into()),
            "XDG_CACHE_HOME" => Some(root.join("xdg/cache").into()),
            _ => None,
        })
        .unwrap();
        std::fs::create_dir_all(&paths.state).unwrap();
        fixture.registration = paths.state.join("service-oc-x.json");
        Self { fixture, paths }
    }
}

// Records each start in `spawns` so the test can detect a replacement loop.
fn restarting(channel: &Channel, binary: &str, mode: &str) -> (Env, PathBuf) {
    let root = channel.fixture.dir.path();
    let spawns = root.join("spawns");
    let program = root.join("opencode-bundled");
    write_script(
        &program,
        &format!(
            "#!/bin/sh\nif [ \"$1\" = --version ]; then echo opencode v{binary}; exit 0; fi\necho $$ >> {}\nexec bun {} {} {mode}\n",
            spawns.display(),
            fixture_script().display(),
            channel.fixture.registration.display()
        ),
    );
    let env = Env {
        ts_bin: Some(program.to_string_lossy().into_owned()),
        channel: Some("oc-x".to_owned()),
        ..Env::default()
    };
    (env, spawns)
}

async fn resolve_replacing(channel: &Channel, env: &Env) -> Result<Connection, connect::Error> {
    let options =
        connect::Options { client_version: "2.1.0-next.1".to_owned(), replace: true, ..connect::Options::default() };
    connect::resolve(transport(), &channel.paths, env, &options).await
}

#[tokio::test(flavor = "multi_thread")]
async fn connect_restarts_a_service_of_another_version_and_attaches_to_the_new_one() {
    needs_bun!();
    let mut channel = Channel::new();
    let old = channel.fixture.spawn("incompatible", &[]);
    channel.fixture.wait_for_file(&channel.fixture.registration).await;
    let (env, spawns) = restarting(&channel, "2.1.0-next.1", "compatible");
    let connection = resolve_replacing(&channel, &env).await.unwrap();
    channel.fixture.pids.push(channel.fixture.pid());
    channel.fixture.exited(old).await;
    assert_eq!(connection.version, "2.1.0-next.1");
    assert_eq!(connection.endpoint.url, channel.fixture.info()["url"]);
    assert_eq!(status(&connection.endpoint.url).await["pid"], channel.fixture.pid());
    assert_eq!(spawned(&spawns), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_managed_launcher_leaves_a_service_running_when_its_policy_does_not_match() {
    needs_bun!();
    for (args, expected) in [(&[][..], "too old to report a managed policy"), (&["2"][..], "enforces policy version 2")]
    {
        let mut channel = Channel::new();
        let old = channel.fixture.spawn("managed", args);
        channel.fixture.wait_for_file(&channel.fixture.registration).await;
        let registered = channel.fixture.info();
        let (mut env, spawns) = restarting(&channel, "2.1.0-next.1", "failed");
        env.managed = true;
        let error = resolve_replacing(&channel, &env).await.unwrap_err().to_string();
        assert!(error.contains(expected), "{error}");
        assert_eq!(channel.fixture.info(), registered);
        assert!(channel.fixture.running(old));
        assert_eq!(spawned(&spawns), 0);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_managed_launcher_replaces_an_unready_managed_service_of_another_version() {
    needs_bun!();
    for mode in ["managed-failed", "managed-starting"] {
        let mut channel = Channel::new();
        let old = channel.fixture.spawn(mode, &[]);
        channel.fixture.wait_for_file(&channel.fixture.registration).await;
        let (mut env, spawns) = restarting(&channel, "2.1.0-next.1", "managed-compatible");
        env.managed = true;
        let connection = resolve_replacing(&channel, &env).await.unwrap();
        channel.fixture.pids.push(channel.fixture.pid());
        channel.fixture.exited(old).await;
        assert_eq!(connection.version, "2.1.0-next.1");
        assert_ne!(channel.fixture.pid(), old);
        assert_eq!(spawned(&spawns), 1);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_managed_launcher_leaves_an_unready_unmanaged_service_running() {
    needs_bun!();
    for mode in ["starting", "failed-owner"] {
        let mut channel = Channel::new();
        let old = channel.fixture.spawn(mode, &[]);
        channel.fixture.wait_for_file(&channel.fixture.registration).await;
        let before = channel.fixture.info();
        let (mut env, spawns) = restarting(&channel, "2.1.0-next.1", "managed-compatible");
        env.managed = true;
        let error = resolve_replacing(&channel, &env).await.unwrap_err().to_string();
        assert!(error.contains("was not started by the managed launcher"), "{mode}: {error}");
        assert_eq!(channel.fixture.info(), before, "{mode}");
        assert!(channel.fixture.running(old), "{mode}");
        assert_eq!(spawned(&spawns), 0, "{mode}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn connect_leaves_a_desktop_gateway_pinned_service_running() {
    needs_bun!();
    let mut channel = Channel::new();
    let old = channel.fixture.spawn("pinned", &[]);
    channel.fixture.wait_for_file(&channel.fixture.registration).await;
    let before = channel.fixture.info();
    let (env, spawns) = restarting(&channel, "2.1.0-next.1", "compatible");
    let error = resolve_replacing(&channel, &env).await.unwrap_err().to_string();
    assert!(error.contains("uses a Desktop gateway pin"), "{error}");
    assert_eq!(channel.fixture.info(), before);
    assert!(channel.fixture.running(old));
    assert_eq!(spawned(&spawns), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn connect_replaces_an_ordinary_service_after_waiting_for_it_to_be_ready() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct ReleaseAfterWaiting {
        transport: Arc<dyn Transport>,
        release: PathBuf,
        starting: AtomicUsize,
    }

    impl Transport for ReleaseAfterWaiting {
        fn send(&self, request: Request) -> BoxFuture<'_, Result<Response, String>> {
            Box::pin(async move {
                let health = request.url.path() == "/api/info";
                let response = self.transport.send(request).await?;
                // Discovery and the first ensure probe both see the incumbent starting.
                if health && response.status == 503 && self.starting.fetch_add(1, Ordering::SeqCst) == 1 {
                    std::fs::write(&self.release, "").unwrap();
                }
                Ok(response)
            })
        }
    }

    needs_bun!();
    let mut channel = Channel::new();
    let old = channel.fixture.spawn("starting", &[]);
    channel.fixture.wait_for_file(&channel.fixture.registration).await;
    let (env, spawns) = restarting(&channel, "2.1.0-next.1", "compatible");
    let transport = Arc::new(ReleaseAfterWaiting {
        transport: transport(),
        release: channel.fixture.file(".release"),
        starting: AtomicUsize::new(0),
    });
    let options =
        connect::Options { client_version: "2.1.0-next.1".to_owned(), replace: true, ..connect::Options::default() };
    let connection = connect::resolve(transport, &channel.paths, &env, &options).await.unwrap();
    assert_eq!(connection.version, "2.1.0-next.1");
    assert_eq!(spawned(&spawns), 1);
    channel.fixture.exited(old).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn connect_restarts_nothing_else() {
    needs_bun!();
    let mut channel = Channel::new();
    let same = channel.fixture.spawn("compatible", &[]);
    channel.fixture.wait_for_file(&channel.fixture.registration).await;
    let (env, spawns) = restarting(&channel, "2.1.0-next.1", "compatible");
    assert_eq!(resolve_replacing(&channel, &env).await.unwrap().version, "2.1.0-next.1");
    assert!(channel.fixture.running(same));
    signal(same, Signal::KILL);
    channel.fixture.exited(same).await;
    let old = channel.fixture.spawn("incompatible", &[]);
    until(|| channel.fixture.registration.exists() && channel.fixture.pid() == old, "the old service").await;
    let ignoring = connect::Options { client_version: "2.1.0-next.1".to_owned(), ..connect::Options::default() };
    let used = connect::resolve(transport(), &channel.paths, &env, &ignoring).await.unwrap();
    assert_eq!(used.version, "1.9.0");
    let other_channel = Env { channel: None, ..env.clone() };
    assert_eq!(resolve_replacing(&channel, &other_channel).await.unwrap().version, "1.9.0");
    let (same_binary, _) = restarting(&channel, "1.9.0", "incompatible");
    assert_eq!(resolve_replacing(&channel, &same_binary).await.unwrap().version, "1.9.0");
    assert!(channel.fixture.running(old));
    assert_eq!(spawned(&spawns), 0);
}

// A restart through the binary the service already runs starts the same version again, so every launch would restart
// it. Whatever its `--version` does (here it hangs), the service is used as it is.
#[tokio::test(flavor = "multi_thread")]
async fn connect_never_restarts_through_the_binary_the_service_runs() {
    needs_bun!();
    let mut channel = Channel::new();
    let root = channel.fixture.dir.path().to_owned();
    let wrapper = root.join("opencode.ts");
    let script = format!(
        "if (process.argv[2] === \"--version\") await new Promise(() => {{}})\nawait import({:?})\n",
        fixture_script()
    );
    std::fs::write(&wrapper, script).unwrap();
    let binary = root.join("opencode-ts");
    let mut build = Command::new("bun");
    build.arg("build").arg("--compile").arg(&wrapper).arg("--outfile").arg(&binary).stdout(Stdio::null());
    assert!(build.status().unwrap().success());
    let registration = channel.fixture.registration.clone();
    let old = channel.fixture.start(Command::new(&binary).arg(&registration).arg("incompatible"));
    channel.fixture.wait_for_file(&registration).await;
    let env =
        Env { ts_bin: Some(binary.to_string_lossy().into_owned()), channel: Some("oc-x".to_owned()), ..Env::default() };
    let connection = resolve_replacing(&channel, &env).await.unwrap();
    assert_eq!(connection.version, "1.9.0");
    assert_eq!(channel.fixture.pid(), old);
    assert!(channel.fixture.running(old));
}

// TS's `local` build registers in channel `local` and never restarts the shared service. A `local` build here uses the
// shared service of another version, whatever the binary's version, and restarts as TS's does in channel `local`.
#[tokio::test(flavor = "multi_thread")]
async fn connect_restarts_for_a_local_build_only_in_channel_local() {
    needs_bun!();
    let mut channel = Channel::new();
    let local = connect::Options { client_version: "local".to_owned(), replace: true, ..connect::Options::default() };
    channel.fixture.registration = channel.paths.state.join("service.json");
    let shared = channel.fixture.spawn("incompatible", &[]);
    channel.fixture.wait_for_file(&channel.fixture.registration).await;
    let (env, spawns) = restarting(&channel, "2.1.0-next.1", "compatible");
    let latest = Env { channel: None, ..env };
    assert_eq!(connect::resolve(transport(), &channel.paths, &latest, &local).await.unwrap().version, "1.9.0");
    assert!(channel.fixture.running(shared));
    assert_eq!(spawned(&spawns), 0);
    signal(shared, Signal::KILL);
    channel.fixture.exited(shared).await;
    std::fs::remove_file(&channel.fixture.registration).unwrap();

    channel.fixture.registration = channel.paths.state.join("service-local.json");
    let old = channel.fixture.spawn("incompatible", &[]);
    channel.fixture.wait_for_file(&channel.fixture.registration).await;
    let (env, spawns) = restarting(&channel, "2.1.0-next.1", "compatible");
    let own = Env { channel: Some("local".to_owned()), ..env };
    let connection = connect::resolve(transport(), &channel.paths, &own, &local).await.unwrap();
    channel.fixture.pids.push(channel.fixture.pid());
    channel.fixture.exited(old).await;
    assert_eq!(connection.version, "2.1.0-next.1");
    assert_eq!(spawned(&spawns), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn connect_fails_with_the_start_error_when_the_restart_fails() {
    needs_bun!();
    let mut channel = Channel::new();
    let old = channel.fixture.spawn("incompatible", &[]);
    channel.fixture.wait_for_file(&channel.fixture.registration).await;
    let (env, spawns) = restarting(&channel, "2.1.0-next.1", "failed");
    let error = resolve_replacing(&channel, &env).await.unwrap_err().to_string();
    assert!(error.contains("Server process exited with code 1"), "{error}");
    channel.fixture.exited(old).await;
    assert!(spawned(&spawns) >= 1);
}
