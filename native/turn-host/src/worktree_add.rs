//! `turn-host --worktree-add --repo <dir> --path <target> -- <git worktree add args>`:
//! a worktree whose files share their blocks with the main checkout (APFS
//! `clonefile`, btrfs/XFS reflink). Where the disk does not clone (ext4, NTFS,
//! another volume) it runs the plain `git worktree add` and nothing else.
//!
//! Git stays the authority. It makes the worktree without a checkout and reads
//! the index from HEAD; only paths of that index are cloned, and a clone stays
//! only when its bytes hash to the blob git would write, so an uncommitted
//! change, an untracked or an ignored file cannot travel. Git then writes
//! whatever was not cloned.
//!
//! A stop (SIGTERM at the caller's deadline or at the server's exit) while the
//! checkout is being filled leaves nothing: a `.git` file in an unfilled folder
//! would pass for a ready checkout. A plain `git worktree add` cleans up itself.
//!
//! The last stdout line says what happened: `{"mode":"clone"|"git",...}`.

use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

use gix_index::entry::{Flags, Mode, Stat};

const USAGE: &str = "usage: turn-host --worktree-add --repo <dir> --path <target> -- <git worktree add args>";
/// Past this many threads the file system, not the hashing, is the limit.
const MAX_THREADS: usize = 4;

static STOPPED: AtomicBool = AtomicBool::new(false);

fn stopped() -> bool {
    STOPPED.load(Ordering::Relaxed)
}

/// Signals only raise the flag from here on. The git children get the default
/// action back on exec, so they still die of the signal sent to the group.
#[cfg(unix)]
fn catch_stops() {
    extern "C" fn stop(_: libc::c_int) {
        STOPPED.store(true, Ordering::Relaxed);
    }
    for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
        unsafe {
            libc::signal(signal, stop as extern "C" fn(libc::c_int) as libc::sighandler_t);
        }
    }
}

#[cfg(not(unix))]
fn catch_stops() {}

struct Request {
    repo: PathBuf,
    path: PathBuf,
    add: Vec<OsString>,
}

fn parse(args: &[OsString]) -> Option<Request> {
    let (mut repo, mut path) = (None, None);
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        match arg.to_str()? {
            "--repo" => repo = rest.next().map(PathBuf::from),
            "--path" => path = rest.next().map(PathBuf::from),
            "--" => {
                let add: Vec<OsString> = rest.cloned().collect();
                return (!add.is_empty()).then_some(Request { repo: repo?, path: path?, add });
            }
            _ => return None,
        }
    }
    None
}

/// Git in `dir`. A checkout of `dir` itself: the variables that would point git
/// somewhere else (set inside a git hook) are dropped.
fn git(dir: &Path) -> Command {
    let mut cmd = Command::new("git");
    for name in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"] {
        cmd.env_remove(name);
    }
    if cfg!(windows) {
        cmd.args(["-c", "core.longpaths=true"]);
    }
    cmd.arg("-C").arg(dir).stdin(Stdio::null());
    cmd
}

/// Stdout of a git command that must succeed.
fn read(dir: &Path, args: &[&str]) -> io::Result<String> {
    let out = git(dir).args(args).stderr(Stdio::inherit()).output()?;
    if !out.status.success() {
        return Err(io::Error::other(format!("git {} failed", args.join(" "))));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim_end_matches(['\n', '\r']).to_string())
}

fn config(dir: &Path, key: &str) -> String {
    read_quiet(dir, &["config", "--get", key]).unwrap_or_default().to_lowercase()
}

fn read_quiet(dir: &Path, args: &[&str]) -> Option<String> {
    let out = git(dir).args(args).stderr(Stdio::null()).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Runs git with its stdout on our stderr (ours carries only the report). The exit code.
fn show(cmd: &mut Command) -> i32 {
    match cmd.stdout(io::stderr()).status() {
        Ok(status) => status.code().unwrap_or(1),
        Err(error) => {
            eprintln!("git did not run: {error}");
            127
        }
    }
}

/// `git worktree add [--no-checkout] <args>`, run as the caller would have run it.
fn worktree_add(req: &Request, no_checkout: bool) -> i32 {
    let mut cmd = Command::new("git");
    if cfg!(windows) {
        cmd.args(["-c", "core.longpaths=true"]);
    }
    cmd.arg("-C").arg(&req.repo).args(["worktree", "add"]).stdin(Stdio::null());
    if no_checkout {
        cmd.arg("--no-checkout");
    }
    show(cmd.args(&req.add))
}

/// The main checkout of the repository of `repo`, and its common git dir.
fn repository(repo: &Path) -> Option<(Option<PathBuf>, PathBuf)> {
    let common = repo.join(read_quiet(repo, &["rev-parse", "--git-common-dir"])?);
    let common = fs::canonicalize(common).ok()?;
    let main = (common.file_name() == Some(OsStr::new(".git"))).then(|| common.parent().map(Path::to_path_buf)).flatten();
    Some((main, common))
}

/// True when a file of the repository's volume can be cloned next to `target`.
fn disk_clones(common: &Path, target: &Path) -> bool {
    let Some(parent) = target.ancestors().skip(1).find(|dir| dir.is_dir()) else { return false };
    let name = format!(".topics-clone-probe-{}", std::process::id());
    let (from, to) = (common.join(&name), parent.join(&name));
    // More than a block: btrfs keeps tiny files inline in the metadata.
    let cloned = fs::write(&from, [7u8; 8192]).and_then(|()| reflink_copy::reflink(&from, &to)).is_ok();
    let _ = fs::remove_file(&from);
    let _ = fs::remove_file(&to);
    cloned
}

/// git-crypt looks for its key in the worktree's own git dir, where it is not.
/// Copied, never linked: on Windows `worktree remove` follows a junction.
fn copy_dir(from: &Path, to: &Path) -> io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

#[cfg(unix)]
fn native_path(bytes: &[u8]) -> Option<&Path> {
    use std::os::unix::ffi::OsStrExt;
    Some(Path::new(OsStr::from_bytes(bytes)))
}

#[cfg(not(unix))]
fn native_path(bytes: &[u8]) -> Option<&Path> {
    std::str::from_utf8(bytes).ok().map(Path::new)
}

/// The paths git would convert on checkout (smudge filter, `ident`, encoding,
/// CRLF): their bytes on disk are not the blob's, so git writes them itself.
fn converted(worktree: &Path, paths: &[&[u8]]) -> io::Result<HashSet<Vec<u8>>> {
    let mut child = git(worktree)
        .args(["check-attr", "--cached", "-z", "--stdin", "filter", "ident", "working-tree-encoding", "eol"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut stdin = child.stdin.take().ok_or_else(|| io::Error::other("no stdin"))?;
    let mut input = Vec::new();
    for path in paths {
        input.extend_from_slice(path);
        input.push(0);
    }
    // Written from another thread: git answers while it still reads.
    let writer = std::thread::spawn(move || stdin.write_all(&input));
    let out = child.wait_with_output()?;
    writer.join().map_err(|_| io::Error::other("check-attr writer"))??;
    if !out.status.success() {
        return Err(io::Error::other("git check-attr failed"));
    }
    let fields: Vec<&[u8]> = out.stdout.split(|&b| b == 0).collect();
    Ok(fields
        .chunks_exact(3)
        .filter(|f| {
            let value = f[2];
            let set = value != b"unspecified" && value != b"unset";
            if f[1] == b"eol" {
                value == b"crlf"
            } else {
                set
            }
        })
        .map(|f| f[0].to_vec())
        .collect())
}

struct Candidate<'a> {
    entry: usize,
    path: &'a Path,
    id: gix_hash::ObjectId,
    executable: bool,
}

#[cfg(unix)]
fn set_mode(path: &Path, executable: bool, umask: u32) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let mode = if executable { 0o777 } else { 0o666 };
    fs::set_permissions(path, fs::Permissions::from_mode(mode & !umask))
}

#[cfg(not(unix))]
fn set_mode(path: &Path, _executable: bool, _umask: u32) -> io::Result<()> {
    let mut permissions = fs::metadata(path)?.permissions();
    #[allow(clippy::permissions_set_readonly_false)]
    permissions.set_readonly(false);
    fs::set_permissions(path, permissions)
}

#[cfg(unix)]
fn umask() -> u32 {
    // Read by writing: called before the threads start.
    unsafe {
        let mask = libc::umask(0o022);
        libc::umask(mask);
        mask as u32
    }
}

#[cfg(not(unix))]
fn umask() -> u32 {
    0
}

/// One file: cloned, checked against the blob, then made to look like a file git
/// just wrote (mode, and a recent mtime so no build takes it for an old one).
fn clone_one(source: &Path, worktree: &Path, file: &Candidate, born: SystemTime, umask: u32) -> Option<Stat> {
    let from = source.join(file.path);
    let to = worktree.join(file.path);
    if !fs::symlink_metadata(&from).ok()?.is_file() {
        return None;
    }
    fs::create_dir_all(to.parent()?).ok()?;
    // Fails on an existing file (two names differing only in case): git's job then.
    reflink_copy::reflink(&from, &to).ok()?;
    let checked = (|| -> io::Result<Option<Stat>> {
        let data = fs::read(&to)?;
        let id = gix_object::compute_hash(file.id.kind(), gix_object::Kind::Blob, &data).map_err(|e| io::Error::other(e.to_string()))?;
        if id != file.id {
            return Ok(None);
        }
        set_mode(&to, file.executable, umask)?;
        fs::File::options().write(true).open(&to)?.set_modified(born)?;
        let meta = gix_index::fs::Metadata::from_path_no_follow(&to)?;
        Stat::from_fs(&meta).map(Some).map_err(io::Error::other)
    })();
    match checked {
        Ok(Some(stat)) => Some(stat),
        _ => {
            let _ = fs::remove_file(&to);
            None
        }
    }
}

fn clone_all(source: &Path, worktree: &Path, files: &[Candidate]) -> Vec<(usize, Stat)> {
    let threads = std::thread::available_parallelism().map_or(1, usize::from).min(MAX_THREADS);
    // One second back: git often compares whole seconds, and reads again every
    // file as young as the index ("racy"), which here would be all of them.
    let (born, umask) = (SystemTime::now() - Duration::from_secs(1), umask());
    let next = std::sync::atomic::AtomicUsize::new(0);
    std::thread::scope(|scope| {
        let workers: Vec<_> = (0..threads)
            .map(|_| {
                scope.spawn(|| {
                    let mut done = Vec::new();
                    while let Some(file) = files.get(next.fetch_add(1, Ordering::Relaxed)).filter(|_| !stopped()) {
                        if let Some(stat) = clone_one(source, worktree, file, born, umask) {
                            done.push((file.entry, stat));
                        }
                    }
                    done
                })
            })
            .collect();
        workers.into_iter().flat_map(|w| w.join().unwrap_or_default()).collect()
    })
}

/// Fills the empty worktree: clones first, git writes the rest. (cloned, files).
fn populate(source: &Path, worktree: &Path) -> io::Result<(usize, usize)> {
    // The index from HEAD, whole: a split index cannot be rewritten below.
    read(worktree, &["-c", "core.splitIndex=false", "read-tree", "HEAD"])?;
    // `git worktree add` carried the sparse patterns over; this marks what they leave out.
    if config(worktree, "core.sparsecheckout") == "true" {
        read(worktree, &["sparse-checkout", "reapply"])?;
    }
    let index_path = worktree.join(read(worktree, &["rev-parse", "--git-path", "index"])?);
    let format = read(worktree, &["rev-parse", "--show-object-format"])?;
    let hash = if format == "sha256" { gix_hash::Kind::Sha256 } else { gix_hash::Kind::Sha1 };
    let mut index = gix_index::File::at(&index_path, hash, false, Default::default()).map_err(|e| io::Error::other(e.to_string()))?;

    let backing = index.path_backing();
    let wanted: Vec<(usize, &[u8])> = index
        .entries()
        .iter()
        .enumerate()
        .filter(|(_, e)| (e.mode == Mode::FILE || e.mode == Mode::FILE_EXECUTABLE) && !e.flags.contains(Flags::SKIP_WORKTREE))
        .map(|(i, e)| (i, AsRef::<[u8]>::as_ref(e.path_in(backing))))
        .collect();
    let paths: Vec<&[u8]> = wanted.iter().map(|&(_, path)| path).collect();
    let skip = converted(worktree, &paths)?;
    let entries = index.entries();
    let files: Vec<Candidate> = wanted
        .iter()
        .filter(|(_, path)| !skip.contains(*path))
        .filter_map(|&(i, path)| {
            Some(Candidate { entry: i, path: native_path(path)?, id: entries[i].id, executable: entries[i].mode == Mode::FILE_EXECUTABLE })
        })
        .collect();
    let total = paths.len();
    let cloned = clone_all(source, worktree, &files);
    drop(files);

    // The stats let git accept the clones without reading them again.
    for &(i, stat) in &cloned {
        index.entries_mut()[i].stat = stat;
    }
    index.write(Default::default(), Default::default()).map_err(|e| io::Error::other(e.to_string()))?;
    complete(worktree)?;
    Ok((cloned.len(), total))
}

/// Git writes every file of HEAD that is missing or differs.
fn complete(worktree: &Path) -> io::Result<()> {
    read(worktree, &["read-tree", "--reset", "-u", "HEAD"]).map(|_| ())
}

/// `git hook run` (2.36) is how the skipped `post-checkout` is run.
fn runs_hooks(dir: &Path) -> bool {
    let Some(version) = read_quiet(dir, &["version"]) else { return false };
    let mut parts = version.split(|c: char| !c.is_ascii_digit()).filter(|p| !p.is_empty()).map(|p| p.parse::<u32>().unwrap_or(0));
    (parts.next().unwrap_or(0), parts.next().unwrap_or(0)) >= (2, 36)
}

/// `git worktree add --no-checkout` runs no hook: the `post-checkout` it skipped.
fn post_checkout(worktree: &Path) -> i32 {
    // Only the git-crypt road gets here on an older git, and it never ran the hook.
    if !runs_hooks(worktree) {
        return 0;
    }
    let Ok(head) = read(worktree, &["rev-parse", "HEAD"]) else { return 1 };
    let null = "0".repeat(head.len());
    show(git(worktree).args(["hook", "run", "--ignore-missing", "post-checkout", "--", &null, &head, "1"]))
}

/// Undoes a worktree that could not be filled, so the next attempt starts clean.
fn discard(req: &Request) {
    let _ = show(git(&req.repo).args(["worktree", "remove", "--force"]).arg(&req.path));
    let _ = show(git(&req.repo).args(["worktree", "prune"]));
    if req.add.first().is_some_and(|a| a == "-b") {
        if let Some(branch) = req.add.get(1) {
            let _ = show(git(&req.repo).args(["branch", "-D"]).arg(branch));
        }
    }
}

/// The same after a stop. `.git` goes first: a SIGKILL may follow shortly, and
/// what it cuts off must not look like a checkout.
fn abandon(req: &Request) -> i32 {
    let _ = fs::remove_file(req.path.join(".git"));
    let _ = fs::remove_dir_all(&req.path);
    discard(req);
    128 + 15
}

fn report(mode: &str, cloned: usize, files: usize) {
    println!("{}", serde_json::json!({"mode": mode, "cloned": cloned, "files": files}));
}

pub fn run(args: &[OsString]) -> i32 {
    let Some(req) = parse(args) else {
        eprintln!("{USAGE}");
        return 2;
    };
    let found = repository(&req.repo);
    let crypt = found.as_ref().map(|(_, common)| common.join("git-crypt")).filter(|dir| dir.is_dir());
    let source = found.and_then(|(main, common)| {
        let source = main.filter(|_| runs_hooks(&req.repo) && disk_clones(&common, &req.path))?;
        // Line endings converted on checkout: the bytes of a clone would not be git's.
        (config(&req.repo, "core.autocrlf") != "true" && config(&req.repo, "core.eol") != "crlf").then_some(source)
    });

    if source.is_none() && crypt.is_none() {
        let code = worktree_add(&req, false);
        if code == 0 {
            report("git", 0, 0);
        }
        return code;
    }

    catch_stops();
    let code = worktree_add(&req, true);
    if code != 0 {
        return code;
    }
    let filled = (|| -> io::Result<(usize, usize)> {
        if let Some(key) = &crypt {
            let git_dir = req.path.join(read(&req.path, &["rev-parse", "--git-dir"])?);
            copy_dir(key, &git_dir.join("git-crypt"))?;
        }
        match &source {
            Some(source) => populate(source, &req.path).or_else(|error| {
                if stopped() {
                    return Err(error);
                }
                eprintln!("cloning failed, git checks out everything: {error}");
                complete(&req.path).map(|()| (0, 0))
            }),
            None => complete(&req.path).map(|()| (0, 0)),
        }
    })();
    if stopped() {
        return abandon(&req);
    }
    match filled {
        Ok((cloned, files)) => {
            // As `git worktree add`: a failing hook leaves the worktree and fails the command.
            let code = post_checkout(&req.path);
            if stopped() {
                return abandon(&req);
            }
            if code == 0 {
                report(if cloned > 0 { "clone" } else { "git" }, cloned, files);
            }
            code
        }
        Err(error) => {
            eprintln!("the worktree could not be checked out: {error}");
            discard(&req);
            1
        }
    }
}
