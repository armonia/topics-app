//! `server/lib/process-cwds.ts`: where every process of the machine works, in one
//! read. An `Err` is a list that could not be read, or is known to be partial,
//! and names who made it so. It is never "nobody": the caller deletes folders.
//!
//! Linux reads `/proc/<pid>/cwd`, macOS one `lsof -d cwd` checked against `ps`.
//! Windows cannot say, so nobody is listed and the folder answers for itself,
//! right before it goes: [`refuses_to_move`]. Without root the system hides the
//! directory of other users' processes: they are always there, so they do not
//! make a read partial.

#[cfg(all(unix, not(target_os = "linux")))]
use std::collections::HashMap;
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessCwd {
    pub command: String,
    pub cwd: String,
}

/// `Err` names the culprit, for a person.
pub type ProcessRead = Result<Vec<ProcessCwd>, String>;

/// A process of ours whose directory the system refused; `start` tells it from a
/// later one with the same pid.
#[cfg(target_os = "linux")]
struct Refused {
    pid: String,
    start: String,
    comm: String,
    code: String,
    status: String,
}

#[cfg(target_os = "linux")]
enum Look {
    Seen(ProcessCwd),
    Refused(Refused),
    Nothing,
}

#[cfg(target_os = "linux")]
fn field<'a>(status: &'a str, name: &str) -> &'a str {
    status.lines().find_map(|l| l.strip_prefix(name)?.strip_prefix(':')).map_or("?", str::trim)
}

#[cfg(target_os = "linux")]
fn look(proc: &Path, pid: &str, uid: u32) -> Look {
    use std::os::unix::fs::MetadataExt;
    let folder = proc.join(pid);
    let text = |name: &str| std::fs::read_to_string(folder.join(name)).unwrap_or_default();
    match std::fs::read_link(folder.join("cwd")) {
        Ok(cwd) => Look::Seen(ProcessCwd { command: text("comm").trim().to_owned(), cwd: cwd.to_string_lossy().into_owned() }),
        Err(error) => {
            if error.kind() == std::io::ErrorKind::NotFound || error.raw_os_error() == Some(libc::ESRCH) {
                return Look::Nothing;
            }
            // A process that hides from its own user (`sd-pam`, `ssh-agent`) has
            // links that belong to root, while `/proc/<pid>` keeps naming the user.
            let owner = std::fs::symlink_metadata(folder.join("cwd")).ok().map(|m| m.uid());
            if owner != Some(uid) && uid != 0 {
                return Look::Nothing;
            }
            let stat = text("stat");
            let start = stat.rsplit_once(')').and_then(|(_, rest)| rest.split_whitespace().nth(19)).unwrap_or("?").to_owned();
            let comm = Some(text("comm").trim().to_owned()).filter(|c| !c.is_empty()).unwrap_or_else(|| "senza nome".into());
            let code = match error.kind() {
                std::io::ErrorKind::PermissionDenied => "EACCES".to_owned(),
                other => format!("{other:?}"),
            };
            Look::Refused(Refused { pid: pid.to_owned(), start, comm, code, status: text("status") })
        }
    }
}

/// The user's own `systemd --user` holds a privilege we lack, so it is refused
/// for as long as the session lasts: counted as a hole, nothing would ever go.
#[cfg(target_os = "linux")]
fn is_session_manager(p: &Refused, reader: &str) -> bool {
    if p.comm != "systemd" || field(&p.status, "PPid") != "1" {
        return false;
    }
    let caps = |status: &str| u64::from_str_radix(field(status, "CapPrm"), 16).ok();
    matches!((caps(&p.status), caps(reader)), (Some(theirs), Some(ours)) if theirs & !ours != 0)
}

/// The same process refused this many times, a pause apart, is a hole.
#[cfg(target_os = "linux")]
const LOOKS: u32 = 3;
#[cfg(target_os = "linux")]
const MAX_LOOKS: u32 = 9;

/// What one process holds open besides its directory: its program and its
/// descriptors. One that cannot be read is nobody's of ours.
#[cfg(target_os = "linux")]
fn open_files(proc: &Path, pid: &str) -> Vec<ProcessCwd> {
    let folder = proc.join(pid);
    let command = std::fs::read_to_string(folder.join("comm")).unwrap_or_default().trim().to_owned();
    let descriptors = std::fs::read_dir(folder.join("fd")).into_iter().flatten().flatten().map(|e| e.path());
    std::iter::once(folder.join("exe"))
        .chain(descriptors)
        .filter_map(|link| std::fs::read_link(link).ok())
        .map(|target| target.to_string_lossy().into_owned())
        .filter(|target| target.starts_with('/'))
        .map(|cwd| ProcessCwd { command: command.clone(), cwd })
        .collect()
}

#[cfg(target_os = "linux")]
fn read_proc(proc: &Path, uid: u32, files: bool) -> ProcessRead {
    let entries = std::fs::read_dir(proc).map_err(|e| e.to_string())?;
    let pids: Vec<String> = entries
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| n.bytes().all(|b| b.is_ascii_digit()))
        .collect();
    let reader = std::fs::read_to_string(proc.join("self/status")).unwrap_or_default();
    let mut seen = Vec::new();
    if files {
        for pid in &pids {
            seen.extend(open_files(proc, pid));
        }
    }
    let held_open = seen.len();
    let mut waiting: Vec<(Refused, u32)> = Vec::new();
    let sort = |found: Look, before: Option<(&str, u32)>, seen: &mut Vec<ProcessCwd>, waiting: &mut Vec<(Refused, u32)>| match found {
        Look::Seen(one) => seen.push(one),
        Look::Refused(p) if !is_session_manager(&p, &reader) => {
            let looks = before.filter(|(start, _)| *start == p.start).map_or(1, |(_, n)| n + 1);
            waiting.push((p, looks));
        }
        _ => {}
    };
    for pid in &pids {
        sort(look(proc, pid, uid), None, &mut seen, &mut waiting);
    }
    for _ in 1..MAX_LOOKS {
        if waiting.iter().all(|(_, looks)| *looks >= LOOKS) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
        for (p, looks) in std::mem::take(&mut waiting) {
            sort(look(proc, &p.pid, uid), Some((&p.start, looks)), &mut seen, &mut waiting);
        }
    }
    if let Some((first, _)) = waiting.first() {
        // Never the arguments: they carry secrets.
        eprintln!("[process-cwds] partial read: {} {} pid {}", first.comm, first.code, first.pid);
        return Err(format!("{}: {}", first.comm, first.code));
    }
    // Not one directory was read: the list is not to be believed.
    if seen.len() <= held_open {
        return Err(proc.to_string_lossy().into_owned());
    }
    Ok(seen)
}

/// lsof escapes what its locale cannot print, as `\xc3\xa8`.
pub fn decode_lsof_name(name: &str) -> String {
    let bytes = name.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = bytes.get(i + 2..i + 4).and_then(|h| std::str::from_utf8(h).ok()).and_then(|h| u8::from_str_radix(h, 16).ok());
        match (bytes[i], bytes.get(i + 1), hex) {
            (b'\\', Some(b'x' | b'X'), Some(byte)) => {
                out.push(byte);
                i += 4;
            }
            (b'\\', Some(b'\\'), _) => {
                out.push(b'\\');
                i += 2;
            }
            (byte, ..) => {
                out.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `lsof -Fpcn` as (pid, process); one whose directory has no path is not in it.
pub fn parse_lsof_cwds(text: &str) -> Vec<(u32, ProcessCwd)> {
    let mut out: Vec<(u32, ProcessCwd)> = Vec::new();
    let (mut pid, mut command) = (0, String::new());
    for line in text.lines() {
        if let Some(number) = line.strip_prefix('p') {
            pid = number.parse().unwrap_or(0);
            command.clear();
        } else if let Some(name) = line.strip_prefix('c') {
            command = decode_lsof_name(name);
        } else if pid > 0 && line.starts_with("n/") {
            out.retain(|(known, _)| *known != pid);
            out.push((pid, ProcessCwd { command: command.clone(), cwd: decode_lsof_name(&line[1..]) }));
        }
    }
    out
}

/// `lsof -Fpcfn` as one entry per path, and the pids whose directory was named:
/// a process without it was not read in full.
pub fn parse_lsof_paths(text: &str) -> (Vec<ProcessCwd>, std::collections::HashSet<u32>) {
    let (mut paths, mut read) = (Vec::new(), std::collections::HashSet::new());
    let (mut pid, mut command, mut fd) = (0, String::new(), "");
    for line in text.lines() {
        if let Some(number) = line.strip_prefix('p') {
            pid = number.parse().unwrap_or(0);
            command.clear();
        } else if let Some(name) = line.strip_prefix('c') {
            command = decode_lsof_name(name);
        } else if let Some(name) = line.strip_prefix('f') {
            fd = name;
        } else if pid > 0 && line.starts_with("n/") {
            if fd == "cwd" {
                read.insert(pid);
            }
            paths.push(ProcessCwd { command: command.clone(), cwd: decode_lsof_name(&line[1..]) });
        }
    }
    (paths, read)
}

/// The living processes of `uid` (0: everybody's) in a `ps` listing; a zombie or
/// an exiting one works nowhere.
#[cfg(all(unix, not(target_os = "linux")))]
fn living_pids(ps: &str, uid: u32) -> HashMap<u32, String> {
    ps.lines()
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            let (pid, owner, state) = (words.next()?, words.next()?, words.next()?);
            if state.contains(['Z', 'E']) || (uid != 0 && owner.parse() != Ok(uid)) {
                return None;
            }
            Some((pid.parse().ok()?, words.collect::<Vec<_>>().join(" ")))
        })
        .collect()
}

#[cfg(all(unix, not(target_os = "linux")))]
fn read_with_lsof(uid: u32, files: bool) -> ProcessRead {
    use topics_server_files::exec;
    let run = |argv: &[&str]| exec::run(argv, exec::Run::default(), std::time::Duration::from_secs(20)).ok().filter(|out| !out.timed_out);
    let ps: [&str; 3] = ["/bin/ps", "-axo", "pid=,uid=,stat=,ucomm="];
    let before = run(&ps);
    let mut lsof = vec!["/usr/sbin/lsof", "-w", "-n", "-P", "+c", "0"];
    lsof.extend(if files { &["-Fpcfn"][..] } else { &["-d", "cwd", "-Fpcn"][..] });
    let list = run(&lsof);
    let after = run(&ps);
    let (Some(before), Some(after)) = (before.filter(|o| o.code == Some(0)), after.filter(|o| o.code == Some(0))) else { return Err("ps".into()) };
    // lsof exits 1 with a good answer when it could not look into some process: the count below judges it.
    let list = list.filter(|o| matches!(o.code, Some(0 | 1))).ok_or("lsof")?;
    let (found, named): (Vec<ProcessCwd>, std::collections::HashSet<u32>) = if files {
        parse_lsof_paths(&list.stdout)
    } else {
        let cwds: HashMap<u32, ProcessCwd> = parse_lsof_cwds(&list.stdout).into_iter().collect();
        let named = cwds.keys().copied().collect();
        (cwds.into_values().collect(), named)
    };
    let still = living_pids(&after.stdout, uid);
    // Alive on both sides of the read and not in it: the read is partial.
    let lived: Vec<(u32, String)> = living_pids(&before.stdout, uid).into_iter().filter(|(pid, _)| still.contains_key(pid)).collect();
    if lived.is_empty() {
        return Err("ps".into());
    }
    match lived.into_iter().find(|(pid, _)| !named.contains(pid)) {
        None => Ok(found),
        Some((_, name)) => Err(if name.is_empty() { "lsof".into() } else { name }),
    }
}

fn read_machine(files: bool) -> ProcessRead {
    #[cfg(target_os = "linux")]
    {
        // SAFETY: a plain system call with no argument.
        read_proc(Path::new("/proc"), unsafe { libc::geteuid() }, files)
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        // SAFETY: a plain system call with no argument.
        let uid = unsafe { libc::geteuid() };
        // One process caught between two states makes a read partial: look twice.
        read_with_lsof(uid, files).or_else(|_| read_with_lsof(uid, files))
    }
    #[cfg(not(unix))]
    {
        let _ = files;
        Ok(Vec::new())
    }
}

/// The directory every process works in.
pub fn read_process_cwds() -> ProcessRead {
    read_machine(false)
}

/// Who holds what: the directory a process works in, and every file it has open
/// from anywhere, one entry per path in `cwd`.
pub fn read_open_paths() -> ProcessRead {
    read_machine(true)
}

/// Windows cannot say where a process works, but it refuses to rename a folder
/// somebody is in: that refusal, asked before anything is touched, is the answer.
pub(super) fn refuses_to_move(path: &Path) -> Option<String> {
    if !cfg!(windows) {
        return None;
    }
    let mut probe = path.as_os_str().to_owned();
    probe.push(".closing");
    match std::fs::rename(path, &probe) {
        Ok(()) => {}
        // A row whose folder is already gone: nobody can be in it.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return None,
        Err(_) => return Some("un processo o un file aperto nella cartella".into()),
    }
    let back = std::fs::rename(&probe, path);
    back.err().map(|error| format!("la cartella è rimasta come {}: {error}", probe.to_string_lossy()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lsof_names_are_decoded_and_a_directory_with_no_path_is_left_out() {
        let read = parse_lsof_cwds("p7\ncpython3\nfcwd\nn/tmp/caff\\xc3\\xa8\np8\ncx\nfcwd\nnunknown\n");
        assert_eq!(read, vec![(7, ProcessCwd { command: "python3".into(), cwd: "/tmp/caffè".into() })]);
    }

    #[cfg(windows)]
    #[test]
    fn a_folder_that_is_gone_or_free_does_not_refuse() {
        let dir = tempfile::TempDir::new().unwrap();
        let folder = dir.path().join("w");
        assert_eq!(refuses_to_move(&folder), None, "gone");
        std::fs::create_dir(&folder).unwrap();
        let open = std::fs::File::create(folder.join("a.txt")).unwrap();
        assert!(refuses_to_move(&folder).is_some(), "a file of it is open");
        drop(open);
        assert_eq!(refuses_to_move(&folder), None, "free");
        assert!(folder.join("a.txt").exists(), "back where it was");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn this_process_is_seen_where_it_works() {
        let here = std::env::current_dir().unwrap().to_string_lossy().into_owned();
        // A read may be partial on a shared machine; when it is whole, we are in it.
        if let Ok(all) = read_process_cwds() {
            assert!(all.iter().any(|p| p.cwd == here));
        }
    }
}
