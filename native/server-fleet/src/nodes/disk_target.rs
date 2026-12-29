//! THE ONE RULE OF WHAT MAY BE CLEARED (`lib/disk-space-target.ts`). An entry
//! goes only when all of this holds; when one part cannot be shown to hold, the
//! entry is only shown.
//!
//! A. One path. The folder measured, the one checked and the one the command
//!    empties are the same resolved folder, and it is handed to the command.
//! B. Nothing outside it. Only commands whose source removes files under it.
//! C. It looks like that cache: a closed list of names.
//! D. Nobody uses it ([`crate::nodes::disk_use`]). That can be known only for a
//!    cache its own tool alone reads: where programs run from the cache (npx,
//!    bun, uv, pnpm) there is no rule, and the entry is only shown.

use std::path::{Path, PathBuf};

/// npm deletes its older log files at every command: with this it finds none too many.
pub const NPM_KEEP_LOGS: &str = "--logs-max=1000000";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClearRule {
    Npm,
    Pip,
    GoBuild,
}

/// The resolved folder, and the command that empties it and nothing else.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClearTarget {
    pub dir: PathBuf,
    pub argv: Vec<String>,
    pub env: Vec<(String, String)>,
    /// A build folder Cargo locks: holding that lock replaces looking for the
    /// tool among the processes ([`crate::nodes::disk_rust::hold`]).
    pub cargo_lock: bool,
}

fn lower_hex(name: &str, len: usize) -> bool {
    name.len() == len && name.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn numbered(name: &str, prefix: &str) -> bool {
    name.strip_prefix(prefix).is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// What every name one level down must look like.
type Inside = fn(&str) -> bool;

impl ClearRule {
    /// The folder the tool names is the cache, or contains it under this name.
    pub fn folder(self) -> Option<&'static str> {
        match self {
            Self::Npm => Some("_cacache"),
            _ => None,
        }
    }

    /// `None`: the name is not one of this cache. `Some(None)`: allowed, nothing asked inside.
    fn known(self, name: &str) -> Option<Option<Inside>> {
        let hex_pair: Inside = |n| lower_hex(n, 2);
        match self {
            // `cache clean` removes `<cache>/_cacache`, and nothing next to it.
            Self::Npm if numbered(name, "content-v") => Some(Some(|n| matches!(n, "sha1" | "sha256" | "sha384" | "sha512" | "md5"))),
            Self::Npm if numbered(name, "index-v") => Some(Some(hex_pair)),
            Self::Npm => matches!(name, "tmp" | "_lastverified").then_some(None),
            // `cache purge` also removes a `selfcheck.json` of old versions: a
            // name anyone may use, so a folder with one is not recognized.
            Self::Pip => match name {
                "http" | "http-v2" => Some(Some(|n| lower_hex(n, 1))),
                "wheels" => Some(Some(hex_pair)),
                "selfcheck" => Some(None),
                _ => None,
            },
            // `fuzz` holds inputs that do not come back: `clean -cache` leaves them.
            Self::GoBuild if lower_hex(name, 2) => Some(Some(|n| n.len() == 66 && n.get(..64).is_some_and(|hex| lower_hex(hex, 64)) && (n.ends_with("-a") || n.ends_with("-d")))),
            Self::GoBuild => matches!(name, "README" | "trim.txt" | "testexpire.txt" | "fuzz").then_some(None),
        }
    }

    /// The tool's documented command, told which folder.
    fn command(self, base: &str) -> (Vec<String>, Vec<(String, String)>) {
        let argv = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        match self {
            Self::Npm => (argv(&["npm", "cache", "clean", "--force", &format!("--cache={base}"), NPM_KEEP_LOGS]), Vec::new()),
            Self::Pip => (argv(&["pip3", "cache", "purge", &format!("--cache-dir={base}")]), Vec::new()),
            Self::GoBuild => (argv(&["go", "clean", "-cache"]), vec![("GOCACHE".into(), base.into()), ("GOTOOLCHAIN".into(), "local".into())]),
        }
    }
}

/// True when only this account writes here: another account's programs cannot
/// be read. A group of its own (same number as the user) shares nothing.
#[cfg(unix)]
pub(crate) fn only_ours(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    // SAFETY: getuid has no preconditions and cannot fail.
    let uid = unsafe { libc::getuid() };
    meta.uid() == uid && meta.mode() & 0o002 == 0 && (meta.mode() & 0o020 == 0 || meta.gid() == meta.uid())
}

#[cfg(not(unix))]
pub(crate) fn only_ours(_: &std::fs::Metadata) -> bool {
    false
}

fn ours_at(path: &Path) -> std::io::Result<bool> {
    Ok(only_ours(&std::fs::symlink_metadata(path)?))
}

/// Part C. Links are refused, not followed: what they point to is outside.
fn has_shape(dir: &Path, rule: ClearRule) -> std::io::Result<bool> {
    if !ours_at(dir)? {
        return Ok(false);
    }
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let Some(known) = entry.file_name().to_str().and_then(|name| rule.known(name)) else { return Ok(false) };
        if kind.is_symlink() || !ours_at(&entry.path())? {
            return Ok(false);
        }
        let Some(inside) = known else { continue };
        if !kind.is_dir() {
            return Ok(false);
        }
        for child in std::fs::read_dir(entry.path())? {
            let child = child?;
            if child.file_type()?.is_symlink() || !child.file_name().to_str().is_some_and(inside) {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

/// What may be cleared for the cache at `named`, the folder the tool said;
/// `None` when it is not certain to be that cache alone.
pub fn clear_target(named: &Path, rule: ClearRule) -> Option<ClearTarget> {
    let base = std::fs::canonicalize(named).ok()?;
    let dir = rule.folder().map_or_else(|| base.clone(), |folder| base.join(folder));
    // The cache itself being a link: the command would follow it elsewhere.
    if std::fs::canonicalize(&dir).ok()? != dir || !has_shape(&dir, rule).ok()? {
        return None;
    }
    let (argv, env) = rule.command(base.to_str()?);
    Some(ClearTarget { dir, argv, env, cargo_lock: false })
}
