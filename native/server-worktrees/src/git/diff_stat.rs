//! `git-diff-stat.ts`, `shared/diff-revs.ts`: which files a `git diff` selector
//! touches, by how much, and the patch.

use std::collections::HashMap;
use std::io::Read;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::porcelain::parse_numstat_z;
use super::text::{prefix16, units};
use crate::api::{git, GitResult};

/// A build folder nobody ignored must not have thousands of files read.
pub const UNTRACKED_FILE_CAP: usize = 500;
/// git's own `core.bigFileThreshold`: past it a file is binary.
const BIG_FILE_BYTES: u64 = 512 * 1024 * 1024;
/// git looks for a NUL in this many leading bytes.
const BINARY_SNIFF_BYTES: usize = 8000;
/// In UTF-16 units, as the client counts them.
const DIFF_PATCH_CAP: usize = 200_000;
const UNQUOTED_PATHS: [&str; 2] = ["-c", "core.quotePath=false"];

/// The two revisions a diff compares, as full ids.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DiffRevs {
    pub base: String,
    /// `None`: the working tree.
    pub head: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeSetFile {
    pub path: String,
    /// `-1` for a binary file.
    pub additions: i64,
    pub deletions: i64,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub orig_path: Option<String>,
}

/// A `ChangeSet` without its `revs`, which the caller resolves.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct DiffBundle {
    pub stat: Vec<ChangeSetFile>,
    pub patch: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct DiffOptions<'a> {
    pub include_untracked: bool,
    pub untracked_cap: usize,
    /// Limits the set to these paths, taken literally. An empty list is an empty set.
    pub paths: Option<&'a [String]>,
}

impl Default for DiffOptions<'_> {
    fn default() -> Self {
        DiffOptions { include_untracked: false, untracked_cap: UNTRACKED_FILE_CAP, paths: None }
    }
}

/// A read that never takes the index lock.
pub fn run_git_read(cwd: &Path, args: &[&str]) -> GitResult {
    let args: Vec<&str> = std::iter::once("--no-optional-locks").chain(args.iter().copied()).collect();
    git(cwd, &args)
}

/// The same, limited to `paths`.
fn read_scoped(cwd: &Path, args: &[&str], paths: Option<&[String]>) -> String {
    let mut all = Vec::new();
    if paths.is_some() {
        all.push("--literal-pathspecs");
    }
    all.extend_from_slice(args);
    if let Some(paths) = paths {
        all.push("--");
        all.extend(paths.iter().map(String::as_str));
    }
    run_git_read(cwd, &all).stdout
}

/// `diff --name-status -z`: the letter, and the old path of a rename or a copy.
fn parse_name_status_z(text: &str) -> HashMap<&str, (char, Option<&str>)> {
    let mut fields = text.split('\0');
    let mut out = HashMap::new();
    while let Some(status) = fields.next() {
        let Some(letter) = status.chars().next() else { continue };
        let orig = if matches!(letter, 'R' | 'C') { fields.next() } else { None };
        if let Some(path) = fields.next().filter(|path| !path.is_empty()) {
            out.insert(path, (letter, orig.filter(|orig| !orig.is_empty())));
        }
    }
    out
}

/// The `diff` attribute of each path: `unset` is binary whatever the bytes say,
/// `set` is text even with a NUL.
fn diff_attributes(cwd: &Path, paths: &[String]) -> HashMap<String, String> {
    if paths.is_empty() {
        return HashMap::new();
    }
    let args: Vec<&str> = ["check-attr", "-z", "diff", "--"].into_iter().chain(paths.iter().map(String::as_str)).collect();
    let out = run_git_read(cwd, &args).stdout;
    let fields: Vec<&str> = out.split('\0').collect();
    fields.chunks_exact(3).map(|record| (record[0].to_owned(), record[2].to_owned())).collect()
}

/// The numstat of an untracked file against nothing, without a process per file.
fn untracked_counts(path: &Path, attribute: Option<&str>) -> (i64, i64) {
    const BINARY: (i64, i64) = (-1, -1);
    let count = || -> std::io::Result<(i64, i64)> {
        let info = std::fs::symlink_metadata(path)?;
        if info.file_type().is_symlink() {
            // Its content is the path of its target: one line.
            return Ok((1, 0));
        }
        if !info.is_file() {
            return Ok((0, 0));
        }
        if attribute == Some("unset") || info.len() > BIG_FILE_BYTES {
            return Ok(BINARY);
        }
        let mut file = std::fs::File::open(path)?;
        let mut chunk = vec![0u8; 64 * 1024];
        let (mut lines, mut seen, mut last) = (0, 0, b'\n');
        loop {
            let read = file.read(&mut chunk)?;
            let Some(end) = chunk[..read].last() else { break };
            let sniffed = read.min(BINARY_SNIFF_BYTES.saturating_sub(seen));
            if attribute != Some("set") && chunk[..sniffed].contains(&0) {
                return Ok(BINARY);
            }
            lines += chunk[..read].iter().filter(|byte| **byte == b'\n').count() as i64;
            last = *end;
            seen += read;
        }
        Ok((lines + i64::from(last != b'\n'), 0))
    };
    count().unwrap_or((0, 0))
}

/// The per-file stat of `range`, and the untracked files it took in.
pub fn git_diff_stat(cwd: &Path, range: &str, options: DiffOptions) -> (Vec<ChangeSetFile>, Vec<String>) {
    let paths = options.paths;
    if paths.is_some_and(<[String]>::is_empty) {
        return Default::default();
    }
    // `-z`, or git quotes the names and folds a rename into one.
    let (numstat, names) = std::thread::scope(|scope| {
        let names = scope.spawn(|| read_scoped(cwd, &["diff", "--name-status", "-z", range], paths));
        let numstat = read_scoped(cwd, &["diff", "--numstat", "-z", range], paths);
        (numstat, names.join().unwrap_or_default())
    });
    let names = parse_name_status_z(&names);
    let mut stat: Vec<ChangeSetFile> = parse_numstat_z(&numstat)
        .into_iter()
        .map(|(path, count)| {
            let (letter, orig) = names.get(path.as_str()).copied().unwrap_or(('M', None));
            let lines = |n: u64| if count.binary { -1 } else { i64::try_from(n).unwrap_or(i64::MAX) };
            ChangeSetFile {
                additions: lines(count.added),
                deletions: lines(count.removed),
                status: letter.to_string(),
                orig_path: orig.map(str::to_owned),
                path,
            }
        })
        .collect();
    let mut untracked = Vec::new();
    if options.include_untracked {
        let others = read_scoped(cwd, &["ls-files", "--others", "--exclude-standard", "-z"], paths);
        untracked = others.split('\0').filter(|f| !f.is_empty()).take(options.untracked_cap).map(str::to_owned).collect();
        let attributes = diff_attributes(cwd, &untracked);
        stat.extend(untracked.iter().map(|file| {
            let (additions, deletions) = untracked_counts(&cwd.join(file), attributes.get(file).map(String::as_str));
            ChangeSetFile { path: file.clone(), additions, deletions, status: "A".into(), orig_path: None }
        }));
    }
    (stat, untracked)
}

/// The changeset of `range`: the whole stat and the patch, cut at its cap.
pub fn git_diff_bundle(cwd: &Path, range: &str, options: DiffOptions) -> DiffBundle {
    if options.paths.is_some_and(<[String]>::is_empty) {
        return DiffBundle::default();
    }
    let options = DiffOptions { untracked_cap: UNTRACKED_FILE_CAP, ..options };
    let (stat, untracked) = git_diff_stat(cwd, range, options);
    let [flag, value] = UNQUOTED_PATHS;
    let mut patch = read_scoped(cwd, &[flag, value, "diff", range], options.paths);
    let mut size = units(&patch);
    for file in &untracked {
        if size > DIFF_PATCH_CAP {
            break;
        }
        // Exit code 1 only means "they differ".
        let added = run_git_read(cwd, &[flag, value, "diff", "--no-index", "--", "/dev/null", file]).stdout;
        if !added.is_empty() && !patch.is_empty() && !patch.ends_with('\n') {
            patch.push('\n');
        }
        patch.push_str(&added);
        size = units(&patch);
    }
    let truncated = size > DIFF_PATCH_CAP;
    if truncated {
        let kept = prefix16(&patch, DIFF_PATCH_CAP).len();
        patch.truncate(kept);
    }
    DiffBundle { stat, patch, truncated }
}
