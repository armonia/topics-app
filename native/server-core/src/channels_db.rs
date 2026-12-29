//! `server/services/channels-db.ts`: opens the channel service's own file to
//! read it, never to write.
//!
//! The file is in WAL mode. A service that stops cleanly takes `-wal` and `-shm`
//! with it, and a read-only connection cannot make them again: SQLite answers
//! "unable to open database file" on a file that is whole. With both gone nobody
//! has it open, so it is read as it stands (`immutable`).

use std::ffi::OsString;
use std::fmt::Write;
use std::path::Path;

use rusqlite::{Connection, OpenFlags};

const READ: OpenFlags = OpenFlags::SQLITE_OPEN_READ_ONLY.union(OpenFlags::SQLITE_OPEN_NO_MUTEX);

/// `\\?\C:\x`, what `canonicalize` answers on Windows, is `C:\x` in a URL: the
/// `?` of the prefix would be read as a folder.
fn without_verbatim(bytes: &[u8]) -> &[u8] {
    match bytes.strip_prefix(br"\\?\") {
        Some(rest) if rest.get(1) == Some(&b':') => rest,
        _ => bytes,
    }
}

/// `pathToFileURL(path).href`, for an absolute path.
fn file_url(path: &Path) -> String {
    let mut bytes = path.as_os_str().as_encoded_bytes();
    if cfg!(windows) {
        bytes = without_verbatim(bytes);
    }
    let mut url = String::from("file://");
    if cfg!(windows) {
        url.push('/');
    }
    for &byte in bytes {
        match byte {
            b'\\' if cfg!(windows) => url.push('/'),
            b':' if cfg!(windows) => url.push(':'),
            b'/' | b'-' | b'_' | b'.' | b'~' | b'0'..=b'9' | b'a'..=b'z' | b'A'..=b'Z' => url.push(char::from(byte)),
            _ => {
                let _ = write!(url, "%{byte:02X}");
            }
        }
    }
    url
}

fn untouched(path: &Path) -> rusqlite::Result<Connection> {
    let path = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    Connection::open_with_flags(format!("{}?immutable=1", file_url(&path)), READ | OpenFlags::SQLITE_OPEN_URI)
}

fn at_work(path: &Path) -> bool {
    ["-wal", "-shm"].iter().any(|side| {
        let mut file = OsString::from(path);
        file.push(side);
        Path::new(&file).exists()
    })
}

pub fn open_channels_db(path: &Path) -> rusqlite::Result<Connection> {
    // Asked first: some builds of SQLite do make the two files again, beside a service that is stopped.
    if path.exists() && !at_work(path) {
        return untouched(path);
    }
    let live = Connection::open_with_flags(path, READ)?;
    // The failure comes with the first read, not with the opening.
    match live.query_row("SELECT count(*) FROM sqlite_master", [], |_| Ok(())) {
        Ok(()) => Ok(live),
        Err(error) if at_work(path) => Err(error),
        Err(_) => {
            drop(live);
            untouched(path)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn count(db: &Connection) -> i64 {
        db.query_row("SELECT count(*) FROM turns", [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn a_verbatim_drive_path_loses_its_prefix_and_nothing_else_does() {
        assert_eq!(without_verbatim(br"\\?\C:\a\c.sqlite"), br"C:\a\c.sqlite");
        for kept in [&br"C:\a"[..], br"\\?\UNC\host\share", br"\\host\share", b"/a/b"] {
            assert_eq!(without_verbatim(kept), kept);
        }
    }

    #[test]
    fn a_stopped_service_is_read_as_it_stands_and_a_running_one_live() {
        let dir = std::env::temp_dir().join(format!("channels db #1 100% {}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("c.sqlite");
        assert!(open_channels_db(&path).is_err(), "no file");
        let service = Connection::open(&path).unwrap();
        service.execute_batch("PRAGMA journal_mode = WAL; CREATE TABLE turns (id INTEGER); INSERT INTO turns VALUES (1);").unwrap();
        assert!(at_work(&path));
        assert_eq!(count(&open_channels_db(&path).unwrap()), 1, "what is still in the -wal is read");
        drop(service);
        assert!(!at_work(&path));
        let db = open_channels_db(&path).unwrap();
        assert_eq!(count(&db), 1);
        assert!(!at_work(&path), "nothing is left beside a stopped service");
        assert!(db.execute("INSERT INTO turns VALUES (2)", []).is_err());
        drop(db);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
