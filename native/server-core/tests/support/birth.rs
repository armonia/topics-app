//! The bench of the worktree birth tests, shared by the crates that make
//! checkouts (`#[path]`): the real turn host behind a script that records how
//! it was called, a repository heavy enough to tell a clone from a copy, and
//! what the disk says a checkout owns alone.
#![allow(dead_code)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

/// What a new worktree may own on a disk that clones.
pub const OWNED_LIMIT: u64 = 20 * 1024 * 1024;
const FILES: usize = 6;
const FILE_BYTES: usize = 4 * 1024 * 1024;

pub fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@localhost", "-C"])
        .arg(dir)
        .args(args)
        .output()
        .expect("git runs");
    assert!(out.status.success(), "git {args:?} in {}: {}", dir.display(), String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

/// Bytes no disk can compress or share by chance.
fn noise(seed: u64) -> Vec<u8> {
    let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    (0..FILE_BYTES / 8)
        .flat_map(|_| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state.to_le_bytes()
        })
        .collect()
}

/// A main checkout on `main` with 24 MiB committed, left dirty afterwards.
pub fn make_repo(repo: &Path) {
    fs::create_dir_all(repo).expect("mkdir");
    git(repo, &["init", "-q", "-b", "main"]);
    git(repo, &["config", "user.name", "t"]);
    git(repo, &["config", "user.email", "t@localhost"]);
    git(repo, &["config", "core.autocrlf", "false"]);
    for i in 0..FILES {
        fs::write(repo.join(format!("blob{i}.bin")), noise(i as u64 + 1)).expect("write");
    }
    fs::write(repo.join("a.txt"), "committed\n").expect("write");
    git(repo, &["add", "-A"]);
    git(repo, &["commit", "-qm", "base"]);
    // None of this may travel.
    fs::write(repo.join("a.txt"), "uncommitted\n").expect("write");
    fs::write(repo.join("untracked.txt"), "mine\n").expect("write");
}

/// The turn host of this checkout, built with `cargo build` in `native/turn-host`.
/// CI builds it before the tests of the crates; a Mac without it is a failure.
pub fn real_turn_host() -> Option<PathBuf> {
    let turn_host = Path::new(env!("CARGO_MANIFEST_DIR")).join("../turn-host/target");
    let named = std::env::var_os("TOPICS_TURN_HOST_BIN").map(PathBuf::from);
    let found = named.into_iter().chain([turn_host.join("release/turn-host"), turn_host.join("debug/turn-host")]).find(|bin| bin.is_file());
    if found.is_none() {
        if cfg!(target_os = "macos") {
            panic!("build native/turn-host first, or name it in TOPICS_TURN_HOST_BIN");
        }
        eprintln!("no turn-host binary: the birth of worktrees is NOT measured here");
    }
    found
}

/// A turn host that writes down how it was asked, then does it.
pub struct Recorded {
    pub bin: PathBuf,
    log: PathBuf,
}

impl Recorded {
    pub fn new(dir: &Path, real: &Path) -> Recorded {
        let (bin, log) = (dir.join("turn-host"), dir.join("turn-host.log"));
        let script = format!("#!/bin/sh\n[ \"$1\" = --features ] || echo \"$*\" >> '{}'\nexec '{}' \"$@\"\n", log.display(), real.display());
        fs::write(&bin, script).expect("write");
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).expect("chmod");
        Recorded { bin, log }
    }

    pub fn calls(&self) -> Vec<String> {
        fs::read_to_string(&self.log).unwrap_or_default().lines().map(str::to_string).collect()
    }
}

/// The checkout is the commit, with nothing of the main checkout's dirt, and on a
/// disk that clones it owns less than `OWNED_LIMIT`.
pub fn assert_born(repo: &Path, checkout: &Path, what: &str) {
    assert_eq!(git(checkout, &["status", "--porcelain"]), "", "{what}");
    assert_eq!(git(checkout, &["rev-parse", "HEAD"]), git(repo, &["rev-parse", "main"]), "{what}");
    assert_eq!(fs::read_to_string(checkout.join("a.txt")).expect("read"), "committed\n", "{what}");
    assert!(!checkout.join("untracked.txt").exists(), "{what}");
    for i in 0..FILES {
        let name = format!("blob{i}.bin");
        assert!(fs::read(checkout.join(&name)).expect("read") == noise(i as u64 + 1), "{what}: {name}");
    }
}

pub fn assert_shares_blocks(checkout: &Path, what: &str) {
    let git_dir = PathBuf::from(git(checkout, &["rev-parse", "--absolute-git-dir"]));
    // Blocks not yet allocated would read as 0.
    let _ = Command::new("sync").status();
    let Some(bytes) = owned(&[checkout, &git_dir]) else {
        eprintln!("{what}: this disk cannot say what a checkout owns alone: size NOT measured");
        return;
    };
    eprintln!("{what}: {:.2} MiB owned alone", bytes as f64 / 1_048_576.0);
    assert!(bytes < OWNED_LIMIT, "{what} owns {bytes} bytes");
}

/// `ATTR_CMNEXT_PRIVATESIZE` of every regular file: 0 for an untouched clone.
#[cfg(target_os = "macos")]
fn owned(dirs: &[&Path]) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    fn private_size(path: &Path) -> u64 {
        let name = std::ffi::CString::new(path.as_os_str().as_bytes()).expect("path");
        // SAFETY: a zeroed attrlist asks for nothing until the two fields below.
        let mut wanted: libc::attrlist = unsafe { std::mem::zeroed() };
        wanted.bitmapcount = libc::ATTR_BIT_MAP_COUNT;
        wanted.forkattr = 0x0000_0008;
        let mut answer = [0u8; 12];
        let options = libc::FSOPT_NOFOLLOW | 0x20; // FSOPT_ATTR_CMN_EXTENDED
        // SAFETY: the buffers outlive the call and their sizes are the ones passed.
        let code = unsafe { libc::getattrlist(name.as_ptr(), (&raw mut wanted).cast(), answer.as_mut_ptr().cast(), answer.len(), options) };
        assert_eq!(code, 0, "getattrlist of {}", path.display());
        u64::from_le_bytes(answer[4..].try_into().expect("8 bytes"))
    }
    fn walk(dir: &Path) -> u64 {
        fs::read_dir(dir).expect("read_dir").map(|entry| {
            let entry = entry.expect("entry");
            let kind = entry.file_type().expect("kind");
            if kind.is_dir() {
                walk(&entry.path())
            } else if kind.is_file() {
                private_size(&entry.path())
            } else {
                0
            }
        }).sum()
    }
    Some(dirs.iter().map(|dir| walk(dir)).sum())
}

/// `btrfs filesystem du`, or `None` when the folder is not on btrfs.
#[cfg(not(target_os = "macos"))]
fn owned(dirs: &[&Path]) -> Option<u64> {
    dirs.iter()
        .map(|dir| {
            let out = Command::new("btrfs").args(["filesystem", "du", "-s", "--raw"]).arg(dir).output().ok()?;
            // "Total  Exclusive  Set shared  Filename", one line per argument.
            let text = String::from_utf8_lossy(&out.stdout).into_owned();
            out.status.success().then(|| text.lines().last()?.split_whitespace().nth(1)?.parse::<u64>().ok()).flatten()
        })
        .sum()
}
