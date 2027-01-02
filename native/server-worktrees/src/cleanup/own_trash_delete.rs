//! A folder that waits for a person in Topics' own Trash (WORKTREE-09): what it holds that
//! git does not, to be read before deciding, and its deletion for good.

use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::Serialize;

use super::card_evidence::LEFT_ONCE;
use super::own_trash::{own_trash_entries, own_trash_turn, take_away, OwnTrashEntry};
use super::saved::is_repository;
use super::slim::{directory_size_bytes, goes_by_name};
use crate::api::{git, run_git, LONG};

/// How many names a person is shown: those that say what is at stake.
const SHOWN: usize = 10;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct InsideFile {
    /// From the top of the folder, with `/`. A repository inside is one name, ending with it.
    pub path: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnTrashInside {
    /// The repositories first, whose commits go too, then the heaviest. At most ten.
    pub files: Vec<InsideFile>,
    /// All of them, the ones not named too.
    pub count: usize,
    /// How many of them are repositories.
    pub repositories: usize,
    pub bytes: u64,
    /// Git said which files it does not have. False: nobody could, and every file counts.
    pub told_by_git: bool,
}

/// What the folder of the entry `id` holds that its commit does not, or has otherwise, but
/// for what can be rebuilt. `Ok(None)`: there is no such entry. `Err`: it could not all be
/// read, and nobody is to decide on half an answer.
pub fn inside_own_trash(dir: &Path, id: &str) -> Result<Option<OwnTrashInside>, String> {
    let Some((_, entry)) = own_trash_entries(dir).into_iter().find(|(_, entry)| entry.id == id) else { return Ok(None) };
    let folder = dir.join(&entry.id).join("folder");
    let as_committed = as_committed(&entry, &folder);
    let mut files = Vec::new();
    list(&folder, "", false, &mut files).map_err(|error| format!("la cartella non si legge tutta: {error}"))?;
    if let Some(known) = &as_committed {
        files.retain(|file: &InsideFile| !known.contains(&file.path));
    }
    let repository = |file: &InsideFile| file.path.ends_with('/');
    files.sort_by(|a, b| (repository(b), b.bytes).cmp(&(repository(a), a.bytes)).then_with(|| a.path.cmp(&b.path)));
    let (count, bytes) = (files.len(), files.iter().map(|file| file.bytes).sum());
    let repositories = files.iter().filter(|file| repository(file)).count();
    files.truncate(SHOWN);
    Ok(Some(OwnTrashInside { files, count, repositories, bytes, told_by_git: as_committed.is_some() }))
}

/// The files of the commit that the folder still has as they were. The folder is no checkout
/// any more, so the project is asked, over an index made for this question: its own is not
/// touched. `None`: no project, no commit or no answer.
fn as_committed(entry: &OwnTrashEntry, folder: &Path) -> Option<HashSet<String>> {
    static ASKED: AtomicU64 = AtomicU64::new(0);
    let (repo, head) = (entry.repo.as_deref()?, entry.head.as_deref()?);
    let at = git(Path::new(repo), &["rev-parse", "--absolute-git-dir"]);
    if !at.ok() {
        return None;
    }
    let index = folder.with_file_name(format!("index-{}-{}", std::process::id(), ASKED.fetch_add(1, Ordering::Relaxed)));
    let env = [("GIT_DIR", at.stdout.trim()), ("GIT_WORK_TREE", "."), ("GIT_INDEX_FILE", index.to_str()?)];
    let ask = |args: &[&str]| {
        let args = [&["-c", "core.fsmonitor=false", "-c", "core.splitIndex=false"], args].concat();
        let env = env.iter().map(|(name, value)| ((*name).to_owned(), (*value).to_owned())).collect();
        let out = run_git(folder, &args, env, LONG);
        out.ok().then(|| out.stdout.split('\0').filter(|name| !name.is_empty()).map(str::to_owned).collect::<HashSet<_>>())
    };
    let known = ask(&["read-tree", head])
        .and_then(|_| ask(&["ls-files", "-z"]))
        .and_then(|all| Some(all.difference(&ask(&["ls-files", "--modified", "-z"])?).cloned().collect()));
    let _ = fs::remove_file(&index);
    known
}

/// Every file below `rel`, but for the folder's own `.git` and the mark of the cleanup. Under a name that can be rebuilt
/// only the repositories are told: one in there is why the folder was not slimmed.
fn list(top: &Path, rel: &str, rebuilt: bool, out: &mut Vec<InsideFile>) -> std::io::Result<()> {
    for entry in fs::read_dir(top.join(rel))? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if rel.is_empty() && (name == ".git" || name == LEFT_ONCE) {
            continue;
        }
        let path = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        let at = entry.path();
        if !entry.file_type()?.is_dir() {
            if !rebuilt {
                out.push(InsideFile { path, bytes: entry.metadata()?.len() });
            }
        } else if is_repository(&at) {
            out.push(InsideFile { path: path + "/", bytes: directory_size_bytes(&at) });
        } else {
            list(top, &path, rebuilt || goes_by_name(&at), out)?;
        }
    }
    Ok(())
}

/// Some branch of the project has the commit of the entry.
fn on_a_branch(entry: &OwnTrashEntry) -> bool {
    let (Some(repo), Some(head)) = (&entry.repo, &entry.head) else { return true };
    let found = git(Path::new(repo), &["for-each-ref", "--count=1", &format!("--contains={head}"), "refs/heads"]);
    found.ok() && !found.stdout.trim().is_empty()
}

/// Deletes the entry `id` for good, for a person who has read what it holds: whoever calls
/// has asked `why_entry_stays`, and only what it holds kept it. They were shown files, not
/// commits: one that no branch has keeps its ref, and stays in the project. `Ok(false)`:
/// there is no such entry. `Err`: why it is still there, whole.
pub fn delete_own_trash(dir: &Path, id: &str) -> Result<bool, String> {
    // Not while a restore is taking it out.
    let _turn = own_trash_turn();
    let Some((_, entry)) = own_trash_entries(dir).into_iter().find(|(_, entry)| entry.id == id) else { return Ok(false) };
    take_away(dir, &entry, on_a_branch(&entry)).map_err(|error| format!("la cartella è ancora intera nel cestino di Topics: {error}"))?;
    println!("[topics-trash] deleted {} ({}) at a person's word", entry.from, entry.id);
    Ok(true)
}
