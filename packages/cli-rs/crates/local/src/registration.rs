//! Reads service registrations and migrates legacy filenames. The registration contains a private password and must
//! have mode 0600.

use std::fmt;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::channel;
use crate::paths::Paths;

/// The registration (`Service.Info`). Unknown fields are ignored, as the TypeScript decoder does.
#[derive(Clone, PartialEq, Eq, Serialize)]
pub struct Registration {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub url: String,
    pub pid: u32,
    #[serde(rename = "processIdentity", skip_serializing_if = "Option::is_none")]
    pub process_identity: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    /// JOLLI: started by the managed launcher (`managed: true`, the only value the schema accepts).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub managed: bool,
    /// A Desktop gateway pin is active. The pin itself is never stored here.
    #[serde(rename = "gatewayPinned", skip_serializing_if = "std::ops::Not::not")]
    pub gateway_pinned: bool,
    /// A TypeScript service reserving the registration while it replaces the owner: it answers 503 until it registers,
    /// and a client waits for it instead of replacing it (`Service.Info.pending`).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub pending: bool,
}

// Keeps the password out of logs.
impl fmt::Debug for Registration {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Registration")
            .field("id", &self.id)
            .field("version", &self.version)
            .field("url", &self.url)
            .field("pid", &self.pid)
            .field("password", &self.password.as_ref().map(|_| "<redacted>"))
            .field("managed", &self.managed)
            .field("gateway_pinned", &self.gateway_pinned)
            .field("pending", &self.pending)
            .finish()
    }
}

impl Registration {
    /// Parses registration text; `None` when it does not match the schema: `url` a string, `pid` a
    /// positive integer (`3.0` counts, as in JavaScript), the optional fields absent or strings
    /// (`null` fails, as with `Schema.optional`), and the boolean markers absent or `true`.
    pub fn parse(text: &str) -> Option<Self> {
        let value: serde_json::Map<String, serde_json::Value> = serde_json::from_str(text).ok()?;
        let optional = |key: &str| match value.get(key) {
            None => Some(None),
            Some(serde_json::Value::String(text)) => Some(Some(text.clone())),
            Some(_) => None,
        };
        let marker = |key: &str| match value.get(key) {
            None => Some(false),
            Some(serde_json::Value::Bool(true)) => Some(true),
            Some(_) => None,
        };
        let pid =
            value.get("pid")?.as_f64().filter(|pid| pid.fract() == 0.0 && *pid > 0.0 && *pid <= f64::from(u32::MAX))?;
        Some(Self {
            id: optional("id")?,
            version: optional("version")?,
            url: value.get("url")?.as_str()?.to_string(),
            pid: pid as u32,
            process_identity: optional("processIdentity")?,
            password: optional("password")?,
            managed: marker("managed")?,
            gateway_pinned: marker("gatewayPinned")?,
            pending: marker("pending")?,
        })
    }

    /// Compares service identity without comparing passwords.
    pub fn same(&self, other: &Self) -> bool {
        self.id == other.id
            && self.version == other.version
            && self.url == other.url
            && self.pid == other.pid
            && self.process_identity == other.process_identity
    }

    /// A decision to stop an owner also depends on the two replacement policy flags.
    pub fn matches(&self, other: &Self) -> bool {
        self.same(other) && self.managed == other.managed && self.gateway_pinned == other.gateway_pinned
    }
}

/// Reads a registration file. A missing or corrupt file is `None`: clients treat both as "no
/// service", and a registering server evicts itself.
pub fn read(file: &Path) -> Option<Registration> {
    Registration::parse(&crate::read_text(file).ok()?)
}

/// Whether the file still names the checked service, or is still unregistered.
pub fn matches(file: &Path, expected: Option<&Registration>) -> bool {
    match (read(file), expected) {
        (Some(current), Some(expected)) => current.matches(expected),
        (None, None) => true,
        _ => false,
    }
}

/// The registration file for a channel and the legacy files migrated into it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Files {
    pub file: PathBuf,
    pub legacy: Vec<PathBuf>,
}

impl Files {
    pub fn new(paths: &Paths, channel: &str) -> Self {
        let name = channel::filename(channel);
        let mut legacy: Vec<PathBuf> =
            channel::legacy_filename(channel).map(|legacy| paths.state.join(legacy)).into_iter().collect();
        // A preview channel once shared `service.json`.
        if name != "service.json" && channel != "local" {
            legacy.push(paths.state.join("service.json"));
        }
        Self { file: paths.state.join(name), legacy }
    }

    /// Copies each legacy registration whose version belongs to the channel into [`Files::file`],
    /// unless the file exists. The TypeScript CLI does this before every service operation.
    pub fn migrate(&self, channel: &str, installed_version: &str) {
        for legacy in &self.legacy {
            let Ok(text) = crate::read_text(legacy) else { continue };
            let Some(info) = Registration::parse(&text) else { continue };
            if !channel::version_belongs_to_channel(info.version.as_deref(), channel, installed_version) {
                continue;
            }
            let _ = write_new_private(&self.file, &text);
        }
    }

    /// Reads [`Files::file`].
    pub fn read(&self) -> Option<Registration> {
        read(&self.file)
    }
}

/// Writes `text` to a file that must not exist yet, mode 0600 (`{ flag: "wx", mode: 0o600 }`).
pub(crate) fn write_new_private(file: &Path, text: &str) -> io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(file)?.write_all(text.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;

    fn paths(root: &Path) -> Paths {
        let state = root.join("state").into_os_string();
        Paths::from_vars(|name| match name {
            "HOME" => Some(OsString::from(root)),
            "XDG_STATE_HOME" => Some(state.clone()),
            _ => None,
        })
        .unwrap()
    }

    #[test]
    fn managed_is_absent_or_true() {
        let parse = |managed: &str| Registration::parse(&format!(r#"{{"url":"http://x","pid":3{managed}}}"#));
        assert!(!parse("").unwrap().managed);
        assert!(parse(r#","managed":true"#).unwrap().managed);
        for invalid in [r#","managed":false"#, r#","managed":"true""#, r#","managed":null"#] {
            assert_eq!(parse(invalid), None, "{invalid}");
        }
        assert_eq!(serde_json::to_value(parse("").unwrap()).unwrap().get("managed"), None);
    }

    #[test]
    fn gateway_pin_marker_is_optional_and_serializes_as_camel_case() {
        let parse = |marker: &str| Registration::parse(&format!(r#"{{"url":"http://x","pid":3{marker}}}"#));
        let legacy = parse("").unwrap();
        assert!(!legacy.gateway_pinned);
        assert_eq!(serde_json::to_value(legacy).unwrap().get("gatewayPinned"), None);
        let pinned = parse(r#","gatewayPinned":true"#).unwrap();
        assert!(pinned.gateway_pinned);
        assert_eq!(serde_json::to_value(pinned).unwrap()["gatewayPinned"], true);
        assert!(parse(r#","gatewayPinned":false"#).is_none());
    }

    #[test]
    fn a_reused_pid_does_not_identify_the_same_registration() {
        let parse = |start: &str| Registration::parse(&format!(r#"{{"url":"http://x","pid":3{start}}}"#));
        let old = parse(r#","processIdentity":"first""#).unwrap();
        let new = parse(r#","processIdentity":"second""#).unwrap();
        assert!(!old.same(&new));
        assert!(!old.same(&parse("").unwrap()));
        assert_eq!(serde_json::to_value(old).unwrap()["processIdentity"], "first");
        assert!(parse(r#","processIdentity":null"#).is_none());
    }

    // The schema is `channel_and_registration_match_typescript`'s (tests/interop.rs).
    #[test]
    fn debug_redacts_the_password() {
        let ok = Registration::parse(r#"{"url":"http://x","pid":3,"password":"hunter2"}"#).unwrap();
        assert_eq!(ok.password.as_deref(), Some("hunter2"));
        assert!(!format!("{ok:?}").contains("hunter2"), "{ok:?}");
    }

    #[test]
    fn default_registration_file_follows_xdg_state_home() {
        let resolve = |state: Option<&str>| {
            let paths = Paths::from_vars(|name| match name {
                "HOME" => Some(OsString::from("/h")),
                "XDG_STATE_HOME" => state.map(OsString::from),
                _ => None,
            })
            .unwrap();
            Files::new(&paths, channel::DEFAULT).file
        };
        assert_eq!(resolve(None), PathBuf::from("/h/.local/state/jollicode/service.json"));
        assert_eq!(resolve(Some("")), PathBuf::from("/h/.local/state/jollicode/service.json"));
        assert_eq!(resolve(Some("/tmp/opencode-state")), PathBuf::from("/tmp/opencode-state/jollicode/service.json"));
    }

    #[test]
    fn files_per_channel() {
        let dir = opencode_util::temp::tempdir().unwrap();
        let p = paths(dir.path());
        let state = p.state.clone();
        assert_eq!(Files::new(&p, "latest"), Files { file: state.join("service.json"), legacy: vec![] });
        assert_eq!(Files::new(&p, "local"), Files { file: state.join("service-local.json"), legacy: vec![] });
        assert_eq!(
            Files::new(&p, "dev"),
            Files {
                file: state.join("service.json"),
                legacy: vec![state.join(format!("service-{}.json", crate::lock::hash("dev")))]
            }
        );
        assert_eq!(
            Files::new(&p, "oc-x"),
            Files {
                file: state.join("service-oc-x.json"),
                legacy: vec![
                    state.join(format!("service-{}.json", crate::lock::hash("oc-x"))),
                    state.join("service.json")
                ],
            }
        );
    }

    #[test]
    fn migrates_only_matching_versions_once() {
        let dir = opencode_util::temp::tempdir().unwrap();
        let p = paths(dir.path());
        fs::create_dir_all(&p.state).unwrap();
        let files = Files::new(&p, "oc-x");
        fs::write(&files.legacy[1], r#"{"version":"9.9.9","url":"http://old","pid":1}"#).unwrap();
        files.migrate("oc-x", "1.0.0");
        assert!(files.read().is_none());
        let text = r#"{"version":"0.0.0-oc-x-7","url":"http://new","pid":2}"#;
        fs::write(&files.legacy[0], text).unwrap();
        files.migrate("oc-x", "1.0.0");
        assert_eq!(fs::read_to_string(&files.file).unwrap(), text);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&files.file).unwrap().permissions().mode() & 0o777, 0o600);
        }
        // An existing registration is never overwritten.
        fs::write(&files.legacy[0], r#"{"version":"1.0.0","url":"http://newer","pid":3}"#).unwrap();
        files.migrate("oc-x", "1.0.0");
        assert_eq!(files.read().unwrap().url, "http://new");
    }
}
