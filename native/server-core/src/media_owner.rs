//! Who wrote a folder an agent made for itself right under `media/`, outside the
//! evidence folders. The owner is the chat or card whose evidence folder the
//! writer has, and its files leave when that one does. The record is a file
//! inside the folder, so it goes wherever the folder goes. It lists the files
//! each one wrote, with their date: only those, still as written, may leave.
//!
//! One line per fact: `key<TAB>ms<TAB>path in the folder`, or `key<TAB>0<TAB>`
//! for a chat or card that uses the folder.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

pub const MARKER: &str = ".topics-owners";
/// The folders of `media/` that Topics fills itself: they never get an owner.
const SYSTEM: [&str; 11] = [
    "chat-evidence", "chat-attachments", "card-evidence", "card-attachments", "agent-screenshots",
    "browser", "phone", "node-delivery", "task-previews", "ci-evidence", "in",
];

/// How the line of [`weight_line`] starts. It names folders to say what they
/// weigh: a stored copy of it cites none of them.
pub const WEIGHT_LINE: &str = "- DISK: your folders";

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

/// One fact of the record. `file` is empty for "uses the folder".
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Entry {
    pub owner: String,
    pub ms: i64,
    pub file: String,
}

fn text_of(folder: &Path) -> std::io::Result<String> {
    match std::fs::read(folder.join(MARKER)) {
        Ok(bytes) => String::from_utf8(bytes).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(error) => Err(error),
    }
}

fn parsed(line: &str) -> Option<Entry> {
    let mut parts = line.splitn(3, '\t');
    let (owner, ms, file) = (parts.next()?, parts.next()?.parse().ok()?, parts.next()?);
    owner.split_once('/').map(|_| Entry { owner: owner.into(), ms, file: file.into() })
}

/// The record of `folder`, empty when it has none. `None` when it cannot be
/// read whole: a line that is lost may be the owner that keeps the folder.
pub fn record(folder: &Path) -> Option<Vec<Entry>> {
    let text = text_of(folder).ok()?;
    if !text.is_empty() && !text.ends_with('\n') {
        return None;
    }
    text.lines().map(parsed).collect()
}

/// Each owner of `folder` once; none when the record cannot be trusted.
pub fn owners(folder: &Path) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for entry in record(folder).unwrap_or_default() {
        if !out.contains(&entry.owner) {
            out.push(entry.owner);
        }
    }
    out
}

/// `key` uses `folder` and wrote these files (path in the folder, date).
pub fn register(folder: &Path, key: &str, files: &[(String, i64)]) -> std::io::Result<()> {
    use std::io::Write;
    let had = text_of(folder)?;
    let known: HashSet<Entry> = had.lines().filter_map(parsed).collect();
    let mut add = String::new();
    // A half-written line stays a line of its own, and keeps the record untrusted.
    if !had.is_empty() && !had.ends_with('\n') {
        add.push_str("?\n");
    }
    if !known.iter().any(|entry| entry.owner == key) && files.is_empty() {
        add.push_str(&format!("{key}\t0\t\n"));
    }
    for (file, ms) in files {
        // A name with a line break cannot be written down: that file stays.
        if !file.contains('\n') && !file.contains('\r') && !known.contains(&Entry { owner: key.into(), ms: *ms, file: file.clone() }) {
            add.push_str(&format!("{key}\t{ms}\t{file}\n"));
        }
    }
    if add.is_empty() {
        return Ok(());
    }
    // One write, so two turns that end together do not mix their lines.
    std::fs::OpenOptions::new().create(true).append(true).open(folder.join(MARKER))?.write_all(add.as_bytes())
}

/// How the record names a file of `folder`.
pub fn name_in(folder: &Path, file: &Path) -> Option<String> {
    file.strip_prefix(folder).ok().and_then(|rel| rel.to_str()).map(|rel| rel.replace('\\', "/"))
}

/// Which files of `folder` are still as one of its owners wrote them.
pub fn written_here(folder: &Path) -> impl Fn(&Path) -> bool + '_ {
    let files: HashSet<(String, i64)> =
        record(folder).unwrap_or_default().into_iter().filter(|e| !e.file.is_empty()).map(|e| (e.file, e.ms)).collect();
    move |file| name_in(folder, file).is_some_and(|name| files.contains(&(name, written_ms(file))))
}

/// Whether `key` wrote a file there, and not only used the folder.
pub fn wrote_in(folder: &Path, key: &str) -> bool {
    record(folder).unwrap_or_default().iter().any(|e| e.owner == key && !e.file.is_empty())
}

pub fn folders_of(media: &Path, key: &str) -> Vec<PathBuf> {
    loose_folders(media).into_iter().filter(|folder| owners(folder).iter().any(|owner| owner == key)).collect()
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
    let wrote = |folder: &PathBuf| wrote_in(folder, &key);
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
        "{WEIGHT_LINE} already weigh about {} GB: {}. Before writing more, delete the intermediates you can regenerate (extracted frames, raw captures, superseded renders); keep sources, finals and what you showed or attached.",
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
        register(&loose, "chat-evidence/t", &[("raw.mov".into(), 5)]).unwrap();
        register(&loose, "chat-evidence/t", &[("raw.mov".into(), 5)]).unwrap();
        assert_eq!(owners(&loose), ["chat-evidence/t"]);
        assert_eq!(record(&loose).unwrap().len(), 1);
        assert_eq!(loose_folders(&at.join("media")), std::slice::from_ref(&loose));
        assert_eq!(weight_line(&evidence), None);
        // Sparse: the length is what counts, no gigabyte is written.
        std::fs::File::create(loose.join("raw.mov")).unwrap().set_len(3 * HEAVY).unwrap();
        let said = weight_line(&evidence).unwrap();
        assert!(said.contains("about 3 GB") && said.contains("renders (3 GB)"), "{said}");
        // A cut line: nobody can say who else was there.
        std::fs::write(loose.join(MARKER), "chat-evidence/t\t5\traw.mov\nchat-evi").unwrap();
        assert_eq!(record(&loose), None);
        register(&loose, "chat-evidence/t", &[("two.mov".into(), 7)]).unwrap();
        assert_eq!(record(&loose), None);
        assert!(owners(&loose).is_empty());
        let _ = std::fs::remove_dir_all(&at);
    }
}
