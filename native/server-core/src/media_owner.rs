//! Who wrote a folder an agent made for itself right under `media/`, outside the
//! evidence folders. The owner is the chat or card whose evidence folder the
//! writer has, and its files leave when that one does. The record is a file
//! inside the folder, so it goes wherever the folder goes.

use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

pub const MARKER: &str = ".topics-owners";
/// The `since` of a chat or card that only uses the folder: it keeps the folder
/// while it is open and has nothing of its own in it.
pub const READ_ONLY: i64 = i64::MAX;

/// The folders of `media/` that Topics fills itself: they never get an owner.
const SYSTEM: [&str; 11] = [
    "chat-evidence", "chat-attachments", "card-evidence", "card-attachments", "agent-screenshots",
    "browser", "phone", "node-delivery", "task-previews", "ci-evidence", "in",
];

/// A chat that holds less than this is told nothing about its weight.
const HEAVY: u64 = 1_000_000_000;

/// `chat-evidence/<id>` or `card-evidence/<id>`: the tail of the writer's evidence folder.
pub fn owner_key(evidence_dir: &Path) -> Option<String> {
    let name = evidence_dir.file_name()?.to_str()?;
    let kind = evidence_dir.parent()?.file_name()?.to_str()?;
    Some(format!("{kind}/{name}"))
}

/// The real folders of `media` that may have an owner. A link leads elsewhere.
pub fn loose_folders(media: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(media) else { return Vec::new() };
    entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter(|e| e.file_name().to_str().is_some_and(|n| !n.starts_with('.') && !SYSTEM.contains(&n)))
        .map(|e| e.path())
        .collect()
}

/// Each owner of `folder` once, and since when it writes there (ms).
pub fn owners(folder: &Path) -> Vec<(String, i64)> {
    let record = std::fs::read_to_string(folder.join(MARKER)).unwrap_or_default();
    let mut out: Vec<(String, i64)> = Vec::new();
    for (key, since) in record.lines().filter_map(|line| line.split_once('\t')).filter_map(|(key, since)| Some((key, since.parse().ok()?))) {
        match out.iter_mut().find(|(owner, _)| owner == key) {
            Some(found) => found.1 = found.1.min(since),
            None => out.push((key.to_string(), since)),
        }
    }
    out
}

/// The first time an owner wrote stays: what it wrote since then is its own.
pub fn register(folder: &Path, key: &str, since_ms: i64) -> std::io::Result<()> {
    use std::io::Write;
    if owners(folder).iter().any(|(owner, since)| owner == key && *since <= since_ms) {
        return Ok(());
    }
    let mut record = std::fs::OpenOptions::new().create(true).append(true).open(folder.join(MARKER))?;
    writeln!(record, "{key}\t{since_ms}")
}

pub fn folders_of(media: &Path, key: &str) -> Vec<PathBuf> {
    loose_folders(media).into_iter().filter(|folder| owners(folder).iter().any(|(owner, _)| owner == key)).collect()
}

/// When this file got here, by its content or by its birth: a copy that keeps
/// the original date is still new. A link is asked about itself.
pub fn written_ms(path: &Path) -> i64 {
    let Ok(meta) = std::fs::symlink_metadata(path) else { return 0 };
    let ms = |t: std::io::Result<std::time::SystemTime>| {
        t.ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
    };
    ms(meta.modified()).max(ms(meta.created()))
}

/// Links are not followed.
fn size_of(dir: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
    entries
        .flatten()
        .map(|e| match e.metadata() {
            Ok(meta) if meta.is_dir() => size_of(&e.path()),
            Ok(meta) if meta.is_file() => meta.len(),
            _ => 0,
        })
        .sum()
}

/// What whoever writes is told once its folders are heavy. In whole gigabytes:
/// the text is part of the prompt and must not change at every turn.
pub fn weight_line(evidence_dir: &Path) -> Option<String> {
    let key = owner_key(evidence_dir)?;
    let media = evidence_dir.parent()?.parent()?;
    let wrote = |folder: &PathBuf| owners(folder).iter().any(|(owner, since)| *owner == key && *since != READ_ONLY);
    let folders = std::iter::once(evidence_dir.to_path_buf()).chain(folders_of(media, &key).into_iter().filter(wrote));
    let mut weighed: Vec<(u64, PathBuf)> = folders.map(|dir| (size_of(&dir), dir)).collect();
    let total: u64 = weighed.iter().map(|(bytes, _)| bytes).sum();
    if total < HEAVY {
        return None;
    }
    weighed.sort_by_key(|(bytes, _)| std::cmp::Reverse(*bytes));
    let gb = |bytes: u64| (bytes + HEAVY / 2) / HEAVY;
    let heaviest: Vec<String> =
        weighed.iter().filter(|(bytes, _)| gb(*bytes) > 0).take(5).map(|(bytes, dir)| format!("{} ({} GB)", dir.display(), gb(*bytes))).collect();
    Some(format!(
        "- DISK: your folders already weigh about {} GB: {}. Before writing more, delete the intermediates you can regenerate (extracted frames, raw captures, superseded renders); keep sources, finals and what you showed or attached.",
        gb(total),
        heaviest.join(", "),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_heavy_owner_is_told_the_weight_of_both_its_folders() {
        let at = std::env::temp_dir().join(format!("media-owner-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&at);
        let evidence = at.join("media/chat-evidence/t");
        let loose = at.join("media/renders");
        std::fs::create_dir_all(&evidence).unwrap();
        std::fs::create_dir_all(&loose).unwrap();
        std::fs::create_dir_all(at.join("media/browser")).unwrap();
        register(&loose, "chat-evidence/t", 5).unwrap();
        register(&loose, "chat-evidence/t", 9).unwrap();
        assert_eq!(owners(&loose), [("chat-evidence/t".to_string(), 5)]);
        assert_eq!(loose_folders(&at.join("media")), std::slice::from_ref(&loose));
        assert_eq!(weight_line(&evidence), None);
        // Sparse: the length is what counts, no gigabyte is written.
        std::fs::File::create(loose.join("raw.mov")).unwrap().set_len(3 * HEAVY).unwrap();
        let said = weight_line(&evidence).unwrap();
        assert!(said.contains("about 3 GB") && said.contains("renders (3 GB)"), "{said}");
        let _ = std::fs::remove_dir_all(&at);
    }
}
