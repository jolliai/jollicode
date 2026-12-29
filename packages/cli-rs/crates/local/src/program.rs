//! Resolve client helpers before setting the child's working directory, like TypeScript's program().
use std::ffi::OsStr;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;

pub fn command(name: impl AsRef<OsStr>) -> io::Result<Command> {
    let path = resolve(name)?;
    let mut command = Command::new(&path);
    if cfg!(windows)
        && path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
    {
        command.env("NoDefaultCurrentDirectoryInExePath", "1");
    }
    Ok(command)
}

pub fn resolve(name: impl AsRef<OsStr>) -> io::Result<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let bin = crate::paths::Paths::from_env().ok().map(|paths| paths.bin);
    lookup(Path::new(name.as_ref()), std::env::split_paths(&path).chain(bin))
}

pub fn absolute_directory(dir: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        if !matches!(dir.components().next(), Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::UNC(..)))
        {
            return false;
        }
    }
    dir.is_absolute()
}

#[cfg(windows)]
pub fn system32() -> PathBuf {
    ["SystemRoot", "windir"]
        .into_iter()
        .filter_map(std::env::var_os)
        .map(PathBuf::from)
        .find(|dir| absolute_directory(dir))
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
        .join("System32")
}

fn lookup(name: &Path, dirs: impl Iterator<Item = PathBuf>) -> io::Result<PathBuf> {
    // Explicit paths, including ./tools/editor, are supplied by the caller.
    if name.parent().is_some_and(|parent| !parent.as_os_str().is_empty()) {
        return Ok(name.to_owned());
    }
    #[cfg(windows)]
    let extensions = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
    for dir in dirs.filter(|dir| absolute_directory(dir)) {
        let file = dir.join(name);
        #[cfg(windows)]
        {
            if name.extension().is_some() && file.is_file() {
                return Ok(file);
            }
            for ext in extensions.split(';').filter(|ext| ext.starts_with('.') && !ext.contains(['/', '\\'])) {
                let mut candidate = file.clone().into_os_string();
                candidate.push(ext);
                let candidate = PathBuf::from(candidate);
                if candidate.is_file() {
                    return Ok(candidate);
                }
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if file.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0) {
                return Ok(file);
            }
        }
    }
    Err(io::Error::new(io::ErrorKind::NotFound, format!("{} not found on PATH", name.display())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_paths_are_preserved_but_relative_search_entries_are_ignored() {
        let explicit = Path::new("./tools/editor");
        assert_eq!(lookup(explicit, std::iter::empty()).unwrap(), explicit);
        let dirs = ["", ".", "tools", "../bin"].map(PathBuf::from);
        assert!(dirs.iter().all(|dir| !absolute_directory(dir)));
        assert_eq!(lookup(Path::new("editor"), dirs.into_iter()).unwrap_err().kind(), io::ErrorKind::NotFound);
    }

    #[test]
    fn finds_the_first_executable_in_absolute_directories() {
        let temp = opencode_util::temp::tempdir().unwrap();
        let file = temp.path().join(if cfg!(windows) { "helper.exe" } else { "helper" });
        std::fs::write(&file, "").unwrap();
        let search = || lookup(Path::new("helper"), std::iter::once(temp.path().to_owned()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert!(search().is_err());
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        assert!(search().unwrap().as_os_str().eq_ignore_ascii_case(file.as_os_str()));
    }

    #[cfg(windows)]
    #[test]
    fn requires_a_drive_or_share_and_rejects_device_paths() {
        for dir in [r"\bin", r"C:bin", r"\\?\C:\bin", r"\\.\pipe"] {
            assert!(!absolute_directory(Path::new(dir)));
        }
        assert!(absolute_directory(Path::new(r"\\server\share")));
        assert!(system32().is_absolute());
    }
}
