//! Who wrote a folder an agent made for itself right under `media/`, outside the
//! evidence folders. The owner is the chat or card whose evidence folder the
//! writer has, and its files leave when that one does. The record is a file
//! inside the folder, so it goes wherever the folder goes. It has a line for each
//! turn that wrote there, `<owner>\t<from>\t<to>` in milliseconds, and one for
//! whoever only used the folder, `<owner>\tuses`.

use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const MARKER: &str = ".topics-owners";
const USES: &str = "uses";

/// A chat or card. Without `turns` it only uses the folder: it keeps it while it is
/// open and has nothing of its own in it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Owner {
    pub key: String,
    /// When each turn that wrote there began and ended.
    pub turns: Vec<(i64, i64)>,
}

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

fn line_of(line: &str) -> Option<(&str, Option<(i64, i64)>)> {
    let (key, what) = line.split_once('\t')?;
    let id = key.strip_prefix("chat-evidence/").or_else(|| key.strip_prefix("card-evidence/"))?;
    // Two lines run into one have a second `/`.
    if id.is_empty() || id.contains('/') {
        return None;
    }
    if what == USES {
        return Some((key, None));
    }
    let (from, to) = what.split_once('\t')?;
    Some((key, Some((from.parse().ok()?, to.parse().ok()?))))
}

/// Each owner of `folder` once. `None` when a line cannot be read: whose it was
/// nobody knows, so nothing of the folder may go.
pub fn owners(folder: &Path) -> Option<Vec<Owner>> {
    let record = match std::fs::read_to_string(folder.join(MARKER)) {
        Ok(record) => record,
        Err(error) if error.kind() == ErrorKind::NotFound => return Some(Vec::new()),
        Err(_) => return None,
    };
    // A last line without its end was cut short.
    if !record.is_empty() && !record.ends_with('\n') {
        return None;
    }
    let mut out: Vec<Owner> = Vec::new();
    for line in record.lines() {
        let (key, turn) = line_of(line)?;
        match out.iter_mut().find(|owner| owner.key == key) {
            Some(found) => found.turns.extend(turn),
            None => out.push(Owner { key: key.to_string(), turns: turn.into_iter().collect() }),
        }
    }
    Some(out)
}

/// One line more, in a single write: turns end together, and half a line hides its
/// owner. `turn` is `None` for whoever only used the folder.
pub fn register(folder: &Path, key: &str, turn: Option<(i64, i64)>) -> std::io::Result<()> {
    let known = |owner: &Owner| owner.key == key && turn.is_none_or(|turn| owner.turns.contains(&turn));
    if owners(folder).is_some_and(|all| all.iter().any(known)) {
        return Ok(());
    }
    let what = turn.map_or(USES.to_string(), |(from, to)| format!("{from}\t{to}"));
    let mut record = std::fs::OpenOptions::new().create(true).append(true).open(folder.join(MARKER))?;
    record.write_all(format!("{key}\t{what}\n").as_bytes())
}

pub fn folders_of(media: &Path, key: &str) -> Vec<PathBuf> {
    let its_own = |folder: &PathBuf| owners(folder).is_some_and(|all| all.iter().any(|owner| owner.key == key));
    loose_folders(media).into_iter().filter(its_own).collect()
}

/// The file was born, and last changed, while one of `owners` was writing there. What a
/// person put in or touched since is not theirs, and what was there before is not either.
/// A disk that cannot say when a file was born answers no.
pub fn wrote(owners: &[Owner], path: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else { return false };
    let during = |at: SystemTime| {
        let Some(ms) = at.duration_since(UNIX_EPOCH).ok().and_then(|d| i64::try_from(d.as_millis()).ok()) else { return false };
        owners.iter().flat_map(|owner| &owner.turns).any(|(from, to)| (*from..=*to).contains(&ms))
    };
    // A copy that keeps the original date changed last when it was born here.
    meta.created().is_ok_and(|born| during(born) && meta.modified().is_ok_and(|changed| during(changed.max(born))))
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
    let wrote = |folder: &PathBuf| owners(folder).is_some_and(|all| all.iter().any(|owner| owner.key == key && !owner.turns.is_empty()));
    let folders = std::iter::once(evidence_dir.to_path_buf()).chain(loose_folders(media).into_iter().filter(wrote));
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
        register(&loose, "chat-evidence/t", None).unwrap();
        register(&loose, "chat-evidence/t", Some((5, 7))).unwrap();
        register(&loose, "chat-evidence/t", None).unwrap();
        register(&loose, "chat-evidence/t", Some((9, 9))).unwrap();
        register(&loose, "chat-evidence/t", Some((5, 7))).unwrap();
        assert_eq!(owners(&loose), Some(vec![Owner { key: "chat-evidence/t".into(), turns: vec![(5, 7), (9, 9)] }]));
        assert_eq!(loose_folders(&at.join("media")), std::slice::from_ref(&loose));
        assert_eq!(weight_line(&evidence), None);
        // Sparse: the length is what counts, no gigabyte is written.
        std::fs::File::create(loose.join("raw.mov")).unwrap().set_len(3 * HEAVY).unwrap();
        let said = weight_line(&evidence).unwrap();
        assert!(said.contains("about 3 GB") && said.contains("renders (3 GB)"), "{said}");
        let _ = std::fs::remove_dir_all(&at);
    }

    #[test]
    fn a_line_that_cannot_be_read_hides_an_owner_and_the_record_says_nothing() {
        let at = std::env::temp_dir().join(format!("media-owner-broken-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&at);
        std::fs::create_dir_all(&at).unwrap();
        assert_eq!(owners(&at), Some(Vec::new()), "no record, no owner");
        let good = "chat-evidence/a\t1\t2\n";
        for broken in ["chat-evidence/b", "chat-evidence/b\n", "chat-evidence/b\tus\n", "chat-evidence/b\t1\n", "chat-evidence/b\t1\t2", "chat-evidence/bchat-evidence/c\t1\t2\n", "\0\0\0\n", "\n"] {
            std::fs::write(at.join(MARKER), format!("{good}{broken}")).unwrap();
            assert_eq!(owners(&at), None, "{broken:?}");
        }
        std::fs::write(at.join(MARKER), format!("{good}chat-evidence/b\tuses\n")).unwrap();
        assert_eq!(owners(&at).unwrap().len(), 2);
        let _ = std::fs::remove_dir_all(&at);
    }
}
