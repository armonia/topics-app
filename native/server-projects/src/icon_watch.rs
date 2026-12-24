//! `services/project-icon-watch.ts`: the icons some window is drawing, looked at
//! again until one changes. Bun watches the folders; here the host asks
//! [`IconWatch::check`] on a timer, which needs no watcher and misses nothing a
//! manifest or a page may name.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::{icon, rows};

/// Projects followed at once; past it the one asked about longest ago is dropped.
const MAX_TRACKED: usize = 128;
/// A symlinked path and its real one are two aliases; more than this is noise.
const MAX_ALIASES: usize = 4;

/// What a route resolved.
#[derive(Debug, Clone)]
pub struct IconSeen {
    pub(crate) real: PathBuf,
    pub(crate) asked: String,
    pub(crate) version: Option<String>,
}

/// One `project:icon` to send.
#[derive(Debug, PartialEq)]
pub struct IconChange {
    /// The path a client asked with: it keys its store on it.
    pub path: String,
    real: PathBuf,
    pub version: Option<String>,
}

impl IconChange {
    /// The frame, and the row whose visibility decides who gets it: a folder
    /// with no project row of its own (`{}`) is the machine's and the owners'.
    pub fn frame(&self, db: &Connection) -> (Value, Value) {
        let row = |path: &str| {
            db.query_row("SELECT * FROM projects WHERE path = ?", [path], rows::project).optional().ok().flatten()
        };
        let project = row(&self.path).or_else(|| row(&self.real.to_string_lossy())).unwrap_or_else(|| json!({}));
        (json!({ "type": "project:icon", "path": self.path, "version": self.version }), project)
    }
}

struct Entry {
    real: PathBuf,
    version: Option<String>,
    aliases: Vec<String>,
}

impl Entry {
    fn changes(&self) -> impl Iterator<Item = IconChange> + '_ {
        self.aliases.iter().map(|path| IconChange { path: path.clone(), real: self.real.clone(), version: self.version.clone() })
    }
}

/// The oldest asked about is first.
#[derive(Default)]
pub struct IconWatch {
    entries: Mutex<Vec<Entry>>,
}

impl IconWatch {
    fn lock(&self) -> MutexGuard<'_, Vec<Entry>> {
        self.entries.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn is_empty(&self) -> bool {
        self.lock().is_empty()
    }

    /// A request just resolved an icon: followed from now on. What to send when
    /// it differs from what was known.
    pub fn observe(&self, seen: IconSeen) -> Vec<IconChange> {
        let mut entries = self.lock();
        let Some(at) = entries.iter().position(|e| e.real == seen.real) else {
            if entries.len() >= MAX_TRACKED {
                entries.remove(0);
            }
            entries.push(Entry { real: seen.real, version: seen.version, aliases: vec![seen.asked] });
            return Vec::new();
        };
        let mut known = entries.remove(at);
        if !known.aliases.contains(&seen.asked) && known.aliases.len() < MAX_ALIASES {
            known.aliases.push(seen.asked);
        }
        let changed = known.version != seen.version;
        known.version = seen.version;
        let out = if changed { known.changes().collect() } else { Vec::new() };
        entries.push(known);
        out
    }

    /// Every followed icon resolved again. Blocking: it reads the disk.
    pub fn check(&self) -> Vec<IconChange> {
        let followed: Vec<(PathBuf, Option<String>)> = self.lock().iter().map(|e| (e.real.clone(), e.version.clone())).collect();
        let mut out = Vec::new();
        for (real, before) in followed {
            let gone = !Path::is_dir(&real);
            let now = if gone { None } else { icon::current_version(&real) };
            if now == before && !gone {
                continue;
            }
            let mut entries = self.lock();
            let Some(at) = entries.iter().position(|e| e.real == real) else { continue };
            // A request got there first and already said it.
            if entries[at].version != before {
                continue;
            }
            entries[at].version = now.clone();
            if now != before {
                out.extend(entries[at].changes());
            }
            // A project folder that no longer exists has nothing left to follow.
            if gone {
                entries.remove(at);
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_icon_that_appears_changes_or_goes_is_said_once() {
        let dir = std::env::temp_dir().join(format!("topics-icon-watch-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let watch = IconWatch::default();
        let seen = |version: Option<String>| IconSeen { real: dir.clone(), asked: "/asked".into(), version };
        assert!(watch.observe(seen(None)).is_empty());
        assert!(watch.check().is_empty());
        std::fs::write(dir.join("favicon.svg"), "<svg/>").unwrap();
        let appeared = watch.check();
        assert_eq!(appeared.len(), 1);
        assert!(appeared[0].version.is_some());
        assert!(watch.check().is_empty(), "said once");
        assert!(watch.observe(seen(appeared[0].version.clone())).is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(watch.check()[0].version, None);
        assert!(watch.is_empty());
    }
}
