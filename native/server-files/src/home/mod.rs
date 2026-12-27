//! The home folder, for the desktop app of this machine (`server/lib/home-files-*.ts`,
//! HOME-FILE-01..08): every touch of the disk the home files make. Who may ask
//! is decided by the route (`server-app`, `wire/home_files.rs`).
//!
//! The boundary is NOT the project one and shares nothing with it. Every answer
//! is about the REAL path and is worked out again at every call: nothing is
//! cached, because a folder can become a link between two calls.

mod copies;
mod disk;
mod save;
pub mod secret;

#[cfg(test)]
mod tests;

pub use disk::Home;

/// Why a call was refused, in the words the app knows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HomeError {
    pub code: &'static str,
    pub detail: Option<String>,
}

impl HomeError {
    pub fn new(code: &'static str) -> Self {
        Self { code, detail: None }
    }
}

impl std::fmt::Display for HomeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.detail {
            Some(detail) => write!(f, "{}: {detail}", self.code),
            None => f.write_str(self.code),
        }
    }
}

pub type Result<T> = std::result::Result<T, HomeError>;

/// What the disk answered (`asHomeFileError`).
#[cfg(unix)]
impl From<std::io::Error> for HomeError {
    fn from(error: std::io::Error) -> Self {
        let code = match error.raw_os_error() {
            Some(libc::ENOENT) => "not_found",
            Some(libc::EEXIST | libc::ENOTEMPTY) => "exists",
            // macOS answers EPERM when its privacy settings refuse, EACCES when the file's own mode does.
            Some(libc::EPERM) if cfg!(target_os = "macos") => "macos_permission",
            Some(libc::EPERM | libc::EACCES) => "no_access",
            Some(libc::ENOSPC | libc::EDQUOT | libc::EFBIG) => "no_space",
            Some(libc::EXDEV) => "other_disk",
            Some(libc::ENOTDIR) => "not_a_folder",
            Some(libc::EISDIR) => "not_a_file",
            Some(libc::ENAMETOOLONG) => "bad_name",
            other => return Self { code: "failed", detail: other.map(|n| format!("os error {n}")) },
        };
        Self::new(code)
    }
}

#[cfg(not(unix))]
impl From<std::io::Error> for HomeError {
    fn from(error: std::io::Error) -> Self {
        use std::io::ErrorKind;
        let code = match error.kind() {
            ErrorKind::NotFound => "not_found",
            ErrorKind::AlreadyExists | ErrorKind::DirectoryNotEmpty => "exists",
            ErrorKind::PermissionDenied => "no_access",
            ErrorKind::StorageFull => "no_space",
            ErrorKind::CrossesDevices => "other_disk",
            ErrorKind::NotADirectory => "not_a_folder",
            ErrorKind::IsADirectory => "not_a_file",
            _ => return Self { code: "failed", detail: Some(error.to_string()) },
        };
        Self::new(code)
    }
}
