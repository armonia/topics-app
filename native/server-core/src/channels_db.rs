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

/// `pathToFileURL(path).href`, for an absolute path.
fn file_url(path: &Path) -> String {
    encoded(path.as_os_str().as_encoded_bytes(), cfg!(windows))
}

fn encoded(mut path: &[u8], windows: bool) -> String {
    let mut url = String::from("file://");
    if windows {
        // The verbatim form `canonicalize` gives: SQLite opens no address with a `?` in it.
        if let Some(share) = path.strip_prefix(br"\\?\UNC\") {
            url.push_str("//");
            path = share;
        } else {
            path = path.strip_prefix(br"\\?\").unwrap_or(path);
            if !path.starts_with(br"\\") {
                url.push('/');
            }
        }
    }
    for &byte in path {
        match byte {
            b'\\' if windows => url.push('/'),
            b':' if windows => url.push(':'),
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
    fn a_windows_path_becomes_an_address_sqlite_opens() {
        let of = |path: &str| encoded(path.as_bytes(), true);
        assert_eq!(of(r"C:\Users\a b\c.sqlite"), "file:///C:/Users/a%20b/c.sqlite");
        assert_eq!(of(r"\\?\C:\Users\c.sqlite"), "file:///C:/Users/c.sqlite");
        assert_eq!(of(r"\\server\share\c.sqlite"), "file:////server/share/c.sqlite");
        assert_eq!(of(r"\\?\UNC\server\share\c.sqlite"), "file:////server/share/c.sqlite");
        assert_eq!(encoded(b"/tmp/a#1", false), "file:///tmp/a%231");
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
