//! `git-porcelain.ts` and `git-numstat.ts`: what `status -z` and `diff --numstat -z` say.

use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};
use topics_server_files::paths;

use crate::api::git;

pub const NUMSTAT_MAX_FILES: usize = 400;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PorcelainEntry {
    pub path: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub orig_path: Option<String>,
}

pub fn parse_porcelain_z(text: &str) -> Vec<PorcelainEntry> {
    let mut fields = text.split('\0');
    let mut out = Vec::new();
    while let Some(record) = fields.next() {
        // `XY path`: at least four characters.
        if record.chars().count() < 4 {
            continue;
        }
        let status: String = record.chars().take(2).collect();
        let path: String = record.chars().skip(3).collect();
        let orig_path = if status.contains(['R', 'C']) { fields.next().filter(|o| !o.is_empty()).map(str::to_owned) } else { None };
        out.push(PorcelainEntry { path, status, orig_path });
    }
    out
}

pub fn scope_to_prefix(entries: &[PorcelainEntry], prefix: &str) -> Vec<PorcelainEntry> {
    entries
        .iter()
        .filter_map(|entry| {
            if prefix.is_empty() {
                return Some(entry.clone());
            }
            let path = entry.path.strip_prefix(prefix).filter(|p| !p.is_empty())?;
            let orig_path = entry.orig_path.as_ref().map(|o| o.strip_prefix(prefix).unwrap_or(o).to_owned());
            Some(PorcelainEntry { path: path.to_owned(), status: entry.status.clone(), orig_path })
        })
        .collect()
}

/// Where `dir` sits inside the repository at `root`: the prefix and the repository name.
pub fn repo_prefix_of(dir: &Path, root: &str) -> (String, String) {
    let nothing = (String::new(), String::new());
    if root.is_empty() {
        return nothing;
    }
    let real = paths::real_or_same(dir);
    let root = paths::real_or_same(Path::new(root));
    let Ok(inside) = real.strip_prefix(&root) else { return nothing };
    if inside.as_os_str().is_empty() {
        return nothing;
    }
    let mut prefix = inside.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/");
    prefix.push('/');
    (prefix, root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default())
}

/// The status of the folder itself, as git lists a whole untracked folder.
pub fn status_of_prefix(entries: &[PorcelainEntry], prefix: &str) -> Option<String> {
    if prefix.is_empty() {
        return None;
    }
    let dir = prefix.trim_end_matches('/');
    entries.iter().find(|e| e.path.trim_end_matches('/') == dir).map(|e| e.status.clone())
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct Numstat {
    pub added: u64,
    pub removed: u64,
    #[serde(skip_serializing_if = "std::ops::Not::not", default)]
    pub binary: bool,
}

fn leading_number(text: &str) -> u64 {
    let digits: String = text.chars().take_while(char::is_ascii_digit).collect();
    digits.parse().unwrap_or(0)
}

pub fn parse_numstat_z(text: &str) -> BTreeMap<String, Numstat> {
    let mut fields = text.split('\0');
    let mut out = BTreeMap::new();
    while let Some(record) = fields.next() {
        let mut parts = record.splitn(3, '\t');
        let (Some(added), Some(removed), Some(mut path)) = (parts.next(), parts.next(), parts.next()) else { continue };
        if path.is_empty() {
            // A rename: the old name, then the new one.
            fields.next();
            match fields.next().filter(|p| !p.is_empty()) {
                Some(new) => path = new,
                None => continue,
            }
        }
        let stat = if added == "-" || removed == "-" {
            Numstat { binary: true, ..Numstat::default() }
        } else {
            Numstat { added: leading_number(added), removed: leading_number(removed), binary: false }
        };
        out.insert(path.to_owned(), stat);
    }
    out
}

#[derive(Debug, Clone, Default)]
pub struct Numstats {
    pub staged: BTreeMap<String, Numstat>,
    pub unstaged: BTreeMap<String, Numstat>,
}

/// Line counts of the working tree and of the index; `only` limits them to paths.
pub fn read_numstats(cwd: &Path, only: Option<&[String]>) -> Numstats {
    if only.is_some_and(<[String]>::is_empty) {
        return Numstats::default();
    }
    let read = |cached: bool| {
        let mut args = vec![if only.is_some() { "--literal-pathspecs" } else { "--no-optional-locks" }, "diff"];
        if cached {
            args.push("--cached");
        }
        args.extend(["--numstat", "-z", "--"]);
        args.extend(only.unwrap_or_default().iter().map(String::as_str));
        let out = git(cwd, &args);
        if out.ok() { parse_numstat_z(&out.stdout) } else { BTreeMap::new() }
    };
    Numstats { unstaged: read(false), staged: read(true) }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StatusFile {
    pub path: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub staged: Option<Numstat>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub unstaged: Option<Numstat>,
}

/// Puts the counts on each file; past the cap no file gets them.
pub fn attach_numstats(files: &mut [StatusFile], stats: &Numstats, prefix: &str) {
    if files.len() > NUMSTAT_MAX_FILES {
        return;
    }
    for file in files {
        let key = format!("{prefix}{}", file.path);
        let mut status = file.status.chars();
        let (index, tree) = (status.next(), status.next());
        if !matches!(index, Some(' ' | '?')) {
            file.staged = stats.staged.get(&key).copied().or(file.staged);
        }
        if !matches!(tree, Some(' ' | '?')) {
            file.unstaged = stats.unstaged.get(&key).copied().or(file.unstaged);
        }
    }
}
