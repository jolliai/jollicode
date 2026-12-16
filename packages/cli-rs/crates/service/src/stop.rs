//! Stops the registered service and waits for its process to exit.

use opencode_api::transport::Transport;
use opencode_local::registration::{self, Registration};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::handoff;
use crate::probe::{self, REQUEST_TIMEOUT};

/// What happens to persistent terminals (`StopOptions.pty`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Pty {
    /// Drop any published handoff.
    #[default]
    Clear,
    /// Publish the terminals for the next service first.
    Handoff,
}

/// The SIGTERM grace period and the wait after SIGKILL: `attempts` polls `interval` apart.
#[derive(Clone, Copy, Debug)]
pub struct Poll {
    pub interval: Duration,
    pub attempts: u32,
}

impl Default for Poll {
    /// 50 ms × 100 (`stopPollInterval`, `stopPollAttempts`).
    fn default() -> Self {
        Self { interval: Duration::from_millis(50), attempts: 100 }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Server process {0} is still running")]
    StillRunning(u32),
    #[error(
        "Process {pid} is not the OpenCode server registered in {}, so it was not stopped. Remove that file if the server is gone.",
        file.display()
    )]
    NotTheServer { pid: u32, file: PathBuf },
    #[error("{0}")]
    Refused(&'static str),
    #[error("Could not remove the previous service's terminal ticket: {0}")]
    Ticket(#[source] std::io::Error),
    #[error("Could not remove the previous service registration: {0}")]
    Registration(#[source] std::io::Error),
}

/// Stops the registered service. Never signal a PID that has been reused by another process.
pub async fn stop(transport: Arc<dyn Transport>, file: &Path, pty: Pty, poll: Poll) -> Result<(), Error> {
    let info = registration::read(file);
    stop_registered(transport, file, info.as_ref(), pty, poll).await
}

/// Stops the service the caller checked. A different service registered in the meantime is not stopped.
pub async fn stop_registered(
    transport: Arc<dyn Transport>,
    file: &Path,
    info: Option<&Registration>,
    pty: Pty,
    poll: Poll,
) -> Result<(), Error> {
    if !registration::matches(file, info) {
        return Ok(());
    }
    if let Some(info) = info
        && running(info.pid)
        && !registered_process(transport.as_ref(), info, file).await
    {
        return Err(Error::NotTheServer { pid: info.pid, file: file.to_owned() });
    }
    match (info, pty) {
        (Some(info), Pty::Handoff) => handoff::prepare(transport, file, info, REQUEST_TIMEOUT).await,
        _ if registration::matches(file, info) => handoff::clear(file),
        _ => {}
    }
    match info {
        Some(info) => terminate(info, file, poll).await,
        None => Ok(()),
    }
}

/// Signals the process in `info` while `file` still registers it: SIGTERM, then SIGKILL when it
/// outlives the grace period. Removes the registration unless another service took it over.
pub async fn terminate(info: &Registration, file: &Path, poll: Poll) -> Result<(), Error> {
    if !registration::matches(file, Some(info)) {
        return Ok(());
    }
    signal(info.pid, Signal::Term);
    // The registration can disappear or change hands before this process exits. Only the pid that
    // was signalled tells whether it has stopped, so escalate on that process.
    if !stopped(info.pid, poll).await {
        signal(info.pid, Signal::Kill);
        if !stopped(info.pid, poll).await {
            return Err(Error::StillRunning(info.pid));
        }
    }
    if registration::matches(file, Some(info)) {
        let _ = std::fs::remove_file(file);
    }
    Ok(())
}

/// A copied registration can have a fresh mtime. Prefer the recorded start identity when present.
/// Legacy registrations rely on the Linux start-time heuristic or a service probe.
async fn registered_process(transport: &dyn Transport, info: &Registration, file: &Path) -> bool {
    if let Some(expected) = &info.process_identity {
        return process_identity(info.pid).await.as_ref() == Some(expected);
    }
    #[cfg(target_os = "linux")]
    if let (Some(started), Ok(written)) = (started(info.pid), std::fs::metadata(file).and_then(|meta| meta.modified()))
    {
        // `/proc` times are in clock ticks; allow for that and for coarse file times.
        return started <= written + Duration::from_secs(1);
    }
    #[cfg(not(target_os = "linux"))]
    let _ = file;
    let probe = probe::probe(transport, info, REQUEST_TIMEOUT).await;
    probe.service.is_some() || probe.timed_out
}

/// When `pid` started: field 22 of `/proc/<pid>/stat`, in clock ticks since boot, against `/proc/uptime`.
#[cfg(target_os = "linux")]
fn started(pid: u32) -> Option<std::time::SystemTime> {
    // USER_HZ, the unit of `/proc` process times, is 100 on every architecture Rust targets but Alpha.
    const TICKS: f64 = 100.0;
    // Keep the legacy fallback to a service probe when the process name cannot be decoded.
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let ticks = start_ticks(stat.as_bytes())? as f64;
    let uptime: f64 = std::fs::read_to_string("/proc/uptime").ok()?.split_whitespace().next()?.parse().ok()?;
    std::time::SystemTime::now().checked_sub(Duration::try_from_secs_f64(uptime - ticks / TICKS).ok()?)
}

#[cfg(target_os = "linux")]
fn start_ticks(stat: &[u8]) -> Option<u64> {
    // The command name may contain parentheses or end mid-character. Only decode the numeric fields after it.
    let end = stat.iter().rposition(|&byte| byte == b')')?;
    std::str::from_utf8(&stat[end + 1..]).ok()?.split_ascii_whitespace().nth(19)?.parse().ok()
}

// Match the start identity written by packages/util/src/flock.ts.
async fn process_identity(pid: u32) -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
        let stat = std::fs::read(format!("/proc/{pid}/stat")).ok()?;
        Some(format!("{}:{}", boot.trim(), start_ticks(&stat)?))
    }
    #[cfg(windows)]
    {
        opencode_util::win::process_identity(pid)
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        let mut command = tokio::process::Command::new("/bin/ps");
        command.args(["-p", &pid.to_string(), "-o", "lstart="]).env("LC_ALL", "C").env("TZ", "UTC").kill_on_drop(true);
        let output = tokio::time::timeout(Duration::from_secs(3), command.output()).await.ok()?.ok()?;
        let start = std::str::from_utf8(&output.stdout).ok()?.trim();
        (output.status.success() && !start.is_empty()).then(|| start.to_owned())
    }
}

#[derive(Clone, Copy)]
pub(crate) enum Signal {
    Term,
    Kill,
}

/// Sends `signal`, ignoring failure (a process that is gone needs none).
pub(crate) fn signal(pid: u32, signal: Signal) {
    #[cfg(unix)]
    {
        use rustix::process::{Pid, Signal as Raw, kill_process};
        let Some(pid) = i32::try_from(pid).ok().and_then(Pid::from_raw) else { return };
        let raw = match signal {
            Signal::Term => Raw::TERM,
            Signal::Kill => Raw::KILL,
        };
        let _ = kill_process(pid, raw);
    }
    // libuv's `uv_kill` terminates the process for either signal.
    #[cfg(windows)]
    {
        let _ = signal;
        let _ = opencode_util::win::terminate(pid);
    }
}

/// Discard a crashed pinned owner's ticket and registration without signalling its PID.
/// A successor must be discovered again, even if the previous owner could not be verified.
pub async fn discard_exited(file: &Path, info: &Registration, managed: bool) -> Result<(), Error> {
    let refusal = probe::managed_refusal(info.managed, managed);
    if refusal.is_some() || !exited(info, process_identity).await {
        if registration::read(file).is_some_and(|current| !current.matches(info)) {
            return Ok(());
        }
        return Err(Error::Refused(refusal.unwrap_or(probe::GATEWAY_PIN_REFUSAL)));
    }
    discard_files(file, info, |path| std::fs::remove_file(path))
}

fn discard_files(file: &Path, info: &Registration, remove: impl Fn(&Path) -> std::io::Result<()>) -> Result<(), Error> {
    if !registration::matches(file, Some(info)) {
        return Ok(());
    }
    // Without a registration the next contender can adopt any readable, unexpired ticket.
    let ticket = handoff::sidecar(file);
    // A ticket that is gone by the time it is looked at was removed meanwhile; only a directory is unusable as one.
    if let Err(error) = remove(&ticket)
        && error.kind() != std::io::ErrorKind::NotFound
        && !ticket
            .symlink_metadata()
            .map_or_else(|lookup| lookup.kind() == std::io::ErrorKind::NotFound, |meta| meta.is_dir())
    {
        return Err(Error::Ticket(error));
    }
    if registration::matches(file, Some(info))
        && let Err(error) = remove(file)
        && error.kind() != std::io::ErrorKind::NotFound
    {
        return Err(Error::Registration(error));
    }
    Ok(())
}

/// Whether the registered owner's process is gone: it no longer runs, or another process took its PID. A lookup that
/// cannot tell counts as running.
pub async fn owner_exited(info: &Registration) -> bool {
    exited(info, process_identity).await
}

/// A denied probe is not evidence that a pinned service has exited.
async fn exited(info: &Registration, identity: impl AsyncFn(u32) -> Option<String>) -> bool {
    #[cfg(unix)]
    {
        let Some(pid) = i32::try_from(info.pid).ok().and_then(rustix::process::Pid::from_raw) else { return false };
        if let Err(error) = rustix::process::test_kill_process(pid) {
            return error == rustix::io::Errno::SRCH;
        }
    }
    #[cfg(windows)]
    if !opencode_util::win::process_alive(info.pid) {
        return true;
    }
    let Some(expected) = info.process_identity.as_deref().filter(|s| !s.is_empty()) else { return false };
    identity(info.pid).await.is_some_and(|current| current != expected)
}

/// Whether `pid` exists (`process.kill(pid, 0)`; any error counts as gone, but on Windows a process this user may
/// not open counts as alive).
pub(crate) fn running(pid: u32) -> bool {
    #[cfg(unix)]
    return i32::try_from(pid)
        .ok()
        .and_then(rustix::process::Pid::from_raw)
        .is_some_and(|pid| rustix::process::test_kill_process(pid).is_ok());
    #[cfg(windows)]
    return opencode_util::win::process_alive(pid);
}

async fn stopped(pid: u32, poll: Poll) -> bool {
    for attempt in 0..=poll.attempts {
        if !running(pid) {
            return true;
        }
        if attempt < poll.attempts {
            tokio::time::sleep(poll.interval).await;
        }
    }
    false
}

#[cfg(all(test, target_os = "linux"))]
#[tokio::test]
async fn a_truncated_process_name_does_not_hide_pid_reuse() {
    // Linux truncates comm to 15 bytes, partway through this final three-byte character.
    let dir = opencode_util::temp::tempdir().unwrap();
    let executable = dir.path().join("abcdefghijklm汉");
    std::os::unix::fs::symlink("/bin/sh", &executable).unwrap();
    let mut child = tokio::process::Command::new(executable)
        .args(["-c", "read line"])
        .stdin(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let pid = child.id().unwrap();
    let file = dir.path().join("service.json");
    let transport = opencode_api::transport::Reqwest::default();
    // A migrated registration can have a newer mtime than the unrelated process.
    for identity in [r#","processIdentity":"previous start""#, ""] {
        let text = format!(r#"{{"url":"http://127.0.0.1:1","pid":{pid},"gatewayPinned":true{identity}}}"#);
        std::fs::write(&file, &text).unwrap();
        let owner = Registration::parse(&text).unwrap();
        assert_eq!(exited(&owner, process_identity).await, !identity.is_empty());
        assert!(!registered_process(&transport, &owner, &file).await);
    }
    assert!(child.try_wait().unwrap().is_none());
    child.kill().await.unwrap();
}

#[cfg(test)]
#[tokio::test]
async fn pinned_service_with_the_same_start_identity_is_still_running() {
    let pid = std::process::id();
    let mut owner =
        Registration::parse(&format!(r#"{{"url":"http://localhost","pid":{pid},"gatewayPinned":true}}"#)).unwrap();
    assert!(!exited(&owner, process_identity).await);
    owner.process_identity = Some(process_identity(pid).await.unwrap());
    assert!(!exited(&owner, process_identity).await);
    assert!(!exited(&owner, async |_| None).await, "an unavailable start identity cannot prove exit");
    owner.process_identity = Some("previous start".to_owned());
    assert!(exited(&owner, process_identity).await);
}

#[cfg(test)]
mod cleanup_tests {
    use super::*;
    use std::fs;
    use std::io::ErrorKind;

    fn registration(file: &Path) -> Registration {
        let text = r#"{"url":"http://localhost","pid":42,"gatewayPinned":true}"#;
        fs::write(file, text).unwrap();
        Registration::parse(text).unwrap()
    }

    #[test]
    fn a_locked_ticket_preserves_a_deletable_registration() {
        let dir = opencode_util::temp::tempdir().unwrap();
        let file = dir.path().join("service.json");
        let old = registration(&file);
        let ticket = handoff::sidecar(&file);
        fs::write(&ticket, "locked").unwrap();
        let result = discard_files(&file, &old, |path| {
            if path == ticket {
                return Err(ErrorKind::PermissionDenied.into());
            }
            fs::remove_file(path)
        });
        assert!(matches!(result, Err(Error::Ticket(_))));
        assert_eq!(registration::read(&file), Some(old));
        assert_eq!(fs::read_to_string(ticket).unwrap(), "locked");
    }

    #[test]
    fn registration_removal_errors_are_reported_unless_the_file_is_already_gone() {
        let dir = opencode_util::temp::tempdir().unwrap();
        let file = dir.path().join("service.json");
        let old = registration(&file);
        let result = discard_files(&file, &old, |path| {
            if path == file {
                return Err(ErrorKind::PermissionDenied.into());
            }
            fs::remove_file(path)
        });
        assert!(matches!(result, Err(Error::Registration(_))));
        assert_eq!(registration::read(&file), Some(old.clone()));
        discard_files(&file, &old, |path| {
            if path == file {
                fs::remove_file(path)?;
            }
            fs::remove_file(path)
        })
        .unwrap();
        assert!(!file.exists());
    }

    #[test]
    fn a_successor_can_register_after_ticket_removal() {
        let dir = opencode_util::temp::tempdir().unwrap();
        let file = dir.path().join("service.json");
        let old = registration(&file);
        let mut next = old.clone();
        next.process_identity = Some("new start".to_owned());
        let ticket = handoff::sidecar(&file);
        fs::write(&ticket, "old").unwrap();
        discard_files(&file, &old, |path| {
            fs::remove_file(path)?;
            if path == ticket {
                fs::write(&file, serde_json::to_vec(&next).unwrap())?;
                fs::write(&ticket, "successor")?;
            }
            Ok(())
        })
        .unwrap();
        assert_eq!(registration::read(&file), Some(next));
        assert_eq!(fs::read_to_string(ticket).unwrap(), "successor");
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn kill_ends_a_running_process() {
        // `ping` waits a second between echoes; `timeout` needs a console on stdin.
        let mut child = std::process::Command::new("ping")
            .args(["-n", "60", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        assert!(running(child.id()));
        signal(child.id(), Signal::Kill);
        child.wait().unwrap();
        assert!(!running(child.id()));
    }
}

#[cfg(test)]
#[tokio::test]
async fn a_service_registered_after_the_check_is_not_stopped() {
    // `service set disabled true` checked no owner; a managed launcher registers one before the stop runs.
    let dir = opencode_util::temp::tempdir().unwrap();
    let file = dir.path().join("service.json");
    let managed = r#"{"url":"http://127.0.0.1:9","pid":2147483646,"managed":true}"#;
    std::fs::write(&file, managed).unwrap();
    let transport: Arc<dyn Transport> = Arc::new(crate::testing::Server::default());
    stop_registered(transport, &file, None, Pty::Clear, Poll::default()).await.unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), managed, "the unchecked owner's registration was cleared");
}
