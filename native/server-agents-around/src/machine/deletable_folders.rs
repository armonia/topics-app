//! `server/lib/deletable-folders.ts`: the "folders agents may delete" setting.
//! Every entry is judged by path alone and one bad entry refuses the whole value.

use super::{js_space, js_trim};

#[derive(Clone, Copy, PartialEq)]
enum Flavour {
    Posix,
    Win32,
}

/// Home and worktree root the entry must not contain.
#[derive(Default)]
pub struct ErasableFolderFacts {
    pub home: Option<String>,
    pub worktree_root: Option<String>,
}

fn win_absolute(entry: &str) -> bool {
    let b = entry.as_bytes();
    b.len() > 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'/' || b[2] == b'\\')
}

fn flavour_of(entry: &str) -> Flavour {
    if win_absolute(entry) { Flavour::Win32 } else { Flavour::Posix }
}

fn normalize_parts<'a>(path: &'a str, separators: &[char]) -> Vec<&'a str> {
    let mut out: Vec<&str> = Vec::new();
    for part in path.split(|c| separators.contains(&c)) {
        match part {
            "" | "." => {}
            ".." => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

fn cwd() -> String {
    std::env::current_dir().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default()
}

impl Flavour {
    fn sep(self) -> char {
        if self == Flavour::Posix { '/' } else { '\\' }
    }

    fn is_absolute(self, path: &str) -> bool {
        match self {
            Flavour::Posix => path.starts_with('/'),
            Flavour::Win32 => path.starts_with(['/', '\\']) || win_absolute(path),
        }
    }

    /// `path.resolve` of one argument.
    fn resolve(self, path: &str) -> String {
        match self {
            Flavour::Posix => {
                let full = if path.starts_with('/') { path.to_owned() } else { format!("{}/{path}", cwd()) };
                format!("/{}", normalize_parts(&full, &['/']).join("/"))
            }
            Flavour::Win32 => {
                let drive = path.len() > 1 && path.as_bytes()[1] == b':' && path.as_bytes()[0].is_ascii_alphabetic();
                let (device, rest) = if drive { path.split_at(2) } else { ("", path) };
                let full = if drive || rest.starts_with(['/', '\\']) { rest.to_owned() } else { format!("{}/{rest}", cwd()) };
                format!("{device}\\{}", normalize_parts(&full, &['/', '\\']).join("\\"))
            }
        }
    }

    /// True for `/` and `C:\`, where `dirname(p) === p`.
    fn is_root(self, resolved: &str) -> bool {
        match self {
            Flavour::Posix => resolved == "/",
            Flavour::Win32 => resolved.ends_with('\\') && !resolved[..resolved.len() - 1].contains('\\'),
        }
    }

    fn same(self, path: &str) -> String {
        if self == Flavour::Win32 { path.to_lowercase() } else { path.to_owned() }
    }

    /// `a` equals `b` or sits under it.
    fn within(self, a: &str, b: &str) -> bool {
        let (x, y) = (self.same(a), self.same(b));
        let base = if y.ends_with(self.sep()) { y.clone() } else { format!("{y}{}", self.sep()) };
        x == y || x.starts_with(&base)
    }
}

fn unsafe_char(c: char) -> bool {
    js_space(c) || c.is_control() || ";<>|&`$\"'\\*?[]{}()!#~".contains(c)
}

/// The canonical entry (no trailing slash) or the reason it is refused.
pub fn judge_erasable_folder(raw: &str, facts: &ErasableFolderFacts) -> Result<String, &'static str> {
    let entry = js_trim(raw);
    let p = flavour_of(entry);
    if entry.is_empty() || !(entry.starts_with('/') || win_absolute(entry)) {
        return Err("relative");
    }
    if entry.split(['/', '\\']).any(|part| part == "..") {
        return Err("traversal");
    }
    // The drive colon of a Windows entry is the only `:` that is not syntax here.
    let checked = if p == Flavour::Win32 { &entry[2..] } else { entry };
    if checked.chars().any(unsafe_char) {
        return Err("unsafe-chars");
    }
    let abs = p.resolve(entry);
    if p.is_root(&abs) {
        return Err("filesystem-root");
    }
    let given_home = facts.home.clone().unwrap_or_else(|| super::expand_home::home_dir_in(&super::process_env));
    let home = p.resolve(&given_home);
    // Only a home written in the entry's own flavour can be compared with it.
    if p.is_absolute(&given_home) && (p == Flavour::Win32 || given_home.starts_with('/')) {
        if p.same(&abs) == p.same(&home) {
            return Err("home");
        }
        if p.within(&home, &abs) {
            return Err("contains-home");
        }
    }
    if let Some(wt) = facts.worktree_root.as_deref().filter(|wt| !wt.is_empty()) {
        if p.is_absolute(wt) && (p == Flavour::Win32 || wt.starts_with('/')) && p.within(&p.resolve(wt), &abs) {
            return Err("contains-worktree-root");
        }
    }
    Ok(abs)
}

/// The entries of a typed or stored value: one per line or comma separated.
pub fn split_erasable_folders(raw: Option<&str>) -> Vec<String> {
    raw.unwrap_or("").split(['\n', ',']).map(js_trim).filter(|p| !p.is_empty()).map(str::to_owned).collect()
}

/// The value to store, or nothing when the list is empty or any entry is refused.
pub fn normalize_erasable_folders(raw: &str, facts: &ErasableFolderFacts) -> Option<String> {
    let entries = split_erasable_folders(Some(raw));
    let mut folders: Vec<String> = Vec::new();
    for entry in &entries {
        let folder = judge_erasable_folder(entry, facts).ok()?;
        if !folders.contains(&folder) {
            folders.push(folder);
        }
    }
    (!folders.is_empty()).then(|| folders.join("\n"))
}

/// True when `next` holds an entry that `prev` did not already allow.
pub fn widens_erasable_folders(prev: Option<&str>, next: Option<&str>) -> bool {
    let before: Vec<String> = split_erasable_folders(prev).iter().map(|p| flavour_of(p).resolve(p)).collect();
    split_erasable_folders(next).iter().any(|n| {
        let abs = flavour_of(n).resolve(n);
        !before.iter().any(|b| flavour_of(b).within(&abs, b))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts() -> ErasableFolderFacts {
        ErasableFolderFacts { home: Some("/home/me".into()), worktree_root: Some("/home/me/.topics/worktrees".into()) }
    }

    #[test]
    fn refuses_by_reason() {
        let cases = [
            ("rel/x", "relative"), ("", "relative"), ("/a/../b", "traversal"), ("/a b", "unsafe-chars"),
            ("/a;rm", "unsafe-chars"), ("/", "filesystem-root"), ("C:/", "filesystem-root"), ("/home/me", "home"),
            ("/home", "contains-home"), ("/home/me/.topics", "contains-worktree-root"),
        ];
        for (entry, reason) in cases {
            assert_eq!(judge_erasable_folder(entry, &facts()), Err(reason), "{entry}");
        }
    }

    #[test]
    fn one_bad_entry_writes_nothing() {
        assert_eq!(normalize_erasable_folders("/srv/a/, /srv/a\n/srv/b", &facts()).as_deref(), Some("/srv/a\n/srv/b"));
        assert_eq!(normalize_erasable_folders("/srv/a,rel", &facts()), None);
        assert_eq!(normalize_erasable_folders(" , ", &facts()), None);
        assert!(widens_erasable_folders(Some("/srv/a"), Some("/srv/b")));
        assert!(!widens_erasable_folders(Some("/srv"), Some("/srv/a")));
    }
}
