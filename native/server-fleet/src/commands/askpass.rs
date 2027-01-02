//! The administrator password of a person's run (CHAT-RUN-06), Linux.
//!
//! A run has no terminal, so `sudo` asks `SUDO_ASKPASS`. The helper it starts
//! (`topics-askpass`) connects to a socket of this run alone and waits; the
//! server draws a field in the chat and writes the answer into that one
//! connection. The password is never stored, logged or put in an argument or
//! an environment.
//!
//! Who may receive it is asked to the kernel, never to the caller:
//! - the helper is a root owned `setgid` file, so the peer's group id on the
//!   socket (`SO_PEERCRED`) says it is that file, and the kernel keeps the
//!   user's other processes from tracing it, reading its memory or preloading
//!   a library into it;
//! - the peer's parent is a `sudo` running as root;
//! - that `sudo` descends from the process of this run.

#[cfg(target_os = "linux")]
pub use linux::{Channel, Events};

use std::path::{Path, PathBuf};

use serde::Serialize;

/// Where the person installs the helper (`scripts/install-askpass.sh`).
pub const HELPER_PATHS: [&str; 2] = ["/usr/local/libexec/topics-askpass", "/usr/libexec/topics-askpass"];

/// The question a run waits on. Never the password.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PasswordPrompt {
    pub id: String,
    pub user: String,
    pub host: String,
    /// The command line of the `sudo` that asks.
    pub command: String,
    /// 1 on the first question; higher means the last password was wrong.
    pub attempt: u32,
    /// `asking`, or `checking` once a password was sent.
    pub phase: &'static str,
}

/// The helper this server accepts answers for.
#[derive(Debug, Clone, PartialEq)]
pub struct Trust {
    pub helper: PathBuf,
    /// The group only the helper runs with. `None` on a test bench.
    pub group: Option<u32>,
}

impl Trust {
    /// The installed helper, or `None`: then no field is ever shown.
    ///
    /// A debug build also takes `TOPICS_ASKPASS_BENCH`, a helper and a `sudo`
    /// without privileges, for the tests. A release build does not read it.
    pub fn find() -> Option<Self> {
        if !cfg!(target_os = "linux") {
            return None;
        }
        if cfg!(debug_assertions) {
            if let Some(helper) = std::env::var_os("TOPICS_ASKPASS_BENCH") {
                return std::fs::canonicalize(helper).ok().map(|helper| Self { helper, group: None });
            }
        }
        HELPER_PATHS.iter().find_map(|path| Self::installed(Path::new(path)))
    }

    /// Accepted only as root installed it: owned by root, `setgid`, in folders
    /// nobody else can write, with a group this server is not a member of.
    #[cfg(unix)]
    pub fn installed(path: &Path) -> Option<Self> {
        use std::os::unix::fs::MetadataExt;
        let helper = std::fs::canonicalize(path).ok()?;
        let meta = std::fs::metadata(&helper).ok()?;
        let sealed = |m: &std::fs::Metadata| m.uid() == 0 && m.mode() & 0o022 == 0;
        if !meta.is_file() || !sealed(&meta) || meta.mode() & 0o2000 == 0 || member_of(meta.gid()) {
            return None;
        }
        for folder in helper.ancestors().skip(1) {
            if !sealed(&std::fs::metadata(folder).ok()?) {
                return None;
            }
        }
        Some(Self { group: Some(meta.gid()), helper })
    }

    #[cfg(not(unix))]
    pub fn installed(_path: &Path) -> Option<Self> {
        None
    }
}

#[cfg(unix)]
fn member_of(group: u32) -> bool {
    // SAFETY: both calls only read this process's credentials into our buffer.
    unsafe {
        if libc::getegid() == group {
            return true;
        }
        let mut groups = vec![0 as libc::gid_t; 1024];
        let n = libc::getgroups(groups.len() as libc::c_int, groups.as_mut_ptr());
        n < 0 || groups[..n as usize].contains(&group)
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use std::collections::{HashMap, VecDeque};
    use std::fs;
    use std::io::{Read, Write};
    use std::net::Shutdown;
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::{Arc, Mutex, MutexGuard};
    use std::time::{Duration, Instant};

    use super::{PasswordPrompt, Trust};

    /// How long a question stays open before it is refused.
    const ASK_FOR: Duration = Duration::from_secs(120);
    /// How long a sent password is watched before the field leaves anyway.
    const CHECK_FOR: Duration = Duration::from_secs(10);
    const CHECK_EVERY: Duration = Duration::from_millis(100);
    /// A `sockaddr_un` path holds 108 bytes.
    const SOCKET_PATH_MAX: usize = 100;

    /// What the channel tells its server. Called from its own threads.
    pub trait Events: Send + Sync {
        /// The question appeared, changed or left.
        fn changed(&self, prompt: Option<PasswordPrompt>);
        /// Nobody answered in time.
        fn expired(&self);
    }

    struct Waiting {
        seq: u64,
        sudo: u32,
        command: String,
        stream: UnixStream,
    }

    struct Shown {
        id: String,
        seq: u64,
        sudo: u32,
        command: String,
        attempt: u32,
        checking: bool,
    }

    #[derive(Default)]
    struct State {
        queue: VecDeque<Waiting>,
        shown: Option<Shown>,
        /// Times each `sudo` has asked: a second question means a wrong password.
        asked: HashMap<u32, u32>,
        next_seq: u64,
    }

    /// The password channel of one run.
    pub struct Channel {
        trust: Trust,
        folder: PathBuf,
        user: String,
        host: String,
        ask_for: Duration,
        /// The run's leader process, 0 until the run is recorded.
        leader: AtomicU32,
        closed: AtomicBool,
        state: Mutex<State>,
        events: Box<dyn Events>,
    }

    fn random_hex() -> Option<String> {
        let mut bytes = [0u8; 12];
        getrandom::fill(&mut bytes).ok()?;
        Some(bytes.iter().map(|b| format!("{b:02x}")).collect())
    }

    fn user_name() -> String {
        let uid = unsafe { libc::getuid() };
        let passwd = fs::read_to_string("/etc/passwd").unwrap_or_default();
        passwd
            .lines()
            .find_map(|line| {
                let mut fields = line.split(':');
                let name = fields.next()?;
                (fields.nth(1)?.parse::<u32>().ok()? == uid).then(|| name.to_string())
            })
            .or_else(|| std::env::var("USER").ok())
            .unwrap_or_else(|| uid.to_string())
    }

    fn host_name() -> String {
        fs::read_to_string("/proc/sys/kernel/hostname").map(|h| h.trim().to_string()).unwrap_or_default()
    }

    /// Parent, state and name, from `/proc/<pid>/stat`: readable whoever owns it.
    fn stat_of(pid: u32) -> Option<(u32, String)> {
        let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let (open, close) = (stat.find('(')?, stat.rfind(')')?);
        let parent = stat.get(close + 2..)?.split(' ').nth(1)?.parse().ok()?;
        Some((parent, stat.get(open + 1..close)?.to_string()))
    }

    fn effective_uid(pid: u32) -> Option<u32> {
        let status = fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
        status.lines().find_map(|l| l.strip_prefix("Uid:"))?.split_whitespace().nth(1)?.parse().ok()
    }

    fn descends_from(mut pid: u32, leader: u32) -> bool {
        for _ in 0..64 {
            if pid == leader {
                return true;
            }
            match stat_of(pid) {
                Some((parent, _)) if parent > 1 => pid = parent,
                _ => return false,
            }
        }
        false
    }

    fn command_line(pid: u32) -> String {
        let raw = fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
        let words: Vec<_> = raw.split(|b| *b == 0).filter(|w| !w.is_empty()).map(String::from_utf8_lossy).collect();
        // Nothing invisible reaches the field.
        words.join(" ").chars().map(|c| if c.is_control() { ' ' } else { c }).collect()
    }

    fn peer_of(stream: &UnixStream) -> Option<libc::ucred> {
        let mut cred = libc::ucred { pid: 0, uid: 0, gid: 0 };
        let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        // SAFETY: `cred` and `len` are ours and sized for the option.
        let ok = unsafe { libc::getsockopt(stream.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED, (&mut cred as *mut libc::ucred).cast(), &mut len) };
        (ok == 0 && cred.pid > 1).then_some(cred)
    }

    fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
        mutex.lock().unwrap_or_else(|p| p.into_inner())
    }

    impl Channel {
        pub fn open(trust: Trust, events: Box<dyn Events>) -> Option<Arc<Self>> {
            Self::open_for(trust, events, ASK_FOR)
        }

        /// `open` with its own wait per question.
        pub fn open_for(trust: Trust, events: Box<dyn Events>, ask_for: Duration) -> Option<Arc<Self>> {
            let folder = std::env::temp_dir().join(format!("topics-ask-{}", random_hex()?));
            fs::DirBuilder::new().mode(0o700).create(&folder).ok()?;
            let socket = folder.join("s");
            // The helper runs with another group but the same user: the folder's mode lets it in.
            let listener = (socket.as_os_str().len() <= SOCKET_PATH_MAX).then(|| UnixListener::bind(&socket).ok()).flatten();
            let Some(listener) = listener else {
                let _ = fs::remove_dir_all(&folder);
                return None;
            };
            let _ = fs::set_permissions(&socket, fs::Permissions::from_mode(0o600));
            let channel = Arc::new(Self {
                trust,
                folder,
                user: user_name(),
                host: host_name(),
                ask_for,
                leader: AtomicU32::new(0),
                closed: AtomicBool::new(false),
                state: Mutex::default(),
                events,
            });
            let accepting = channel.clone();
            std::thread::Builder::new().name("askpass".into()).spawn(move || {
                for stream in listener.incoming() {
                    if accepting.closed.load(Ordering::Acquire) {
                        break;
                    }
                    let Ok(stream) = stream else { break };
                    let channel = accepting.clone();
                    std::thread::spawn(move || channel.serve(stream));
                }
            }).expect("a thread starts");
            Some(channel)
        }

        /// What the run's environment gets. `sudo` without `-A` turns to the
        /// helper only when it has no terminal and `DISPLAY` is set, hence the
        /// placeholder where the machine has none.
        pub fn env(&self, has_display: bool) -> Vec<(String, String)> {
            let text = |p: PathBuf| p.to_string_lossy().into_owned();
            let mut env = vec![
                ("SUDO_ASKPASS".to_string(), text(self.trust.helper.clone())),
                ("TOPICS_ASKPASS_SOCKET".to_string(), text(self.folder.join("s"))),
            ];
            if !has_display {
                env.push(("DISPLAY".to_string(), ":topics".to_string()));
            }
            env
        }

        /// The run exists and is recorded: its `sudo` may now ask.
        pub fn lead(&self, pid: u32) {
            self.leader.store(pid, Ordering::Release);
        }

        fn wait_for_leader(&self) -> Option<u32> {
            let until = Instant::now() + Duration::from_secs(5);
            loop {
                match self.leader.load(Ordering::Acquire) {
                    0 if Instant::now() < until && !self.closed.load(Ordering::Acquire) => std::thread::sleep(Duration::from_millis(10)),
                    0 => return None,
                    pid => return Some(pid),
                }
            }
        }

        /// The `sudo` behind this connection and its command line, or `None`.
        fn judge(&self, stream: &UnixStream) -> Option<(u32, String)> {
            let peer = peer_of(stream)?;
            if peer.uid != unsafe { libc::getuid() } || self.trust.group.is_some_and(|g| peer.gid != g) {
                return None;
            }
            let (sudo, _) = stat_of(peer.pid as u32)?;
            let (_, name) = stat_of(sudo)?;
            if name != "sudo" || (self.trust.group.is_some() && effective_uid(sudo)? != 0) {
                return None;
            }
            descends_from(sudo, self.wait_for_leader()?).then(|| {
                let line = command_line(sudo);
                (sudo, if line.is_empty() { "sudo".to_string() } else { line })
            })
        }

        fn serve(self: Arc<Self>, mut stream: UnixStream) {
            // Refused: the connection closes with nothing written.
            let Some((sudo, command)) = self.judge(&stream) else { return };
            let Ok(mut reader) = stream.try_clone() else { return };
            if stream.write_all(b"ask\n").is_err() {
                return;
            }
            let seq = {
                let mut state = lock(&self.state);
                if self.closed.load(Ordering::Acquire) {
                    return;
                }
                state.next_seq += 1;
                let waiting = Waiting { seq: state.next_seq, sudo, command, stream };
                let seq = waiting.seq;
                // Asking again while its last password is checked: that one was wrong.
                if state.shown.as_ref().is_some_and(|s| s.sudo == sudo) {
                    state.shown = None;
                    state.queue.push_front(waiting);
                } else {
                    state.queue.push_back(waiting);
                }
                if state.shown.is_none() {
                    self.show_next(&mut state);
                }
                seq
            };
            // The helper sends nothing more: the end of this read is its end.
            let mut rest = [0u8; 16];
            while matches!(reader.read(&mut rest), Ok(n) if n > 0) {}
            self.withdraw(seq);
        }

        fn view(&self, shown: &Shown) -> PasswordPrompt {
            PasswordPrompt {
                id: shown.id.clone(),
                user: self.user.clone(),
                host: self.host.clone(),
                command: shown.command.clone(),
                attempt: shown.attempt,
                phase: if shown.checking { "checking" } else { "asking" },
            }
        }

        fn show_next(self: &Arc<Self>, state: &mut State) {
            let Some(next) = state.queue.front() else {
                self.events.changed(None);
                return;
            };
            let (sudo, seq, command) = (next.sudo, next.seq, next.command.clone());
            let attempt = state.asked.entry(sudo).or_insert(0);
            *attempt += 1;
            let shown = Shown { id: random_hex().unwrap_or_else(|| seq.to_string()), seq, sudo, command, attempt: *attempt, checking: false };
            self.events.changed(Some(self.view(&shown)));
            let (id, wait, me) = (shown.id.clone(), self.ask_for, Arc::downgrade(self));
            state.shown = Some(shown);
            std::thread::spawn(move || {
                std::thread::sleep(wait);
                let Some(me) = me.upgrade() else { return };
                if me.is_open(&id) {
                    me.events.expired();
                }
            });
        }

        /// A helper left without an answer (its `sudo` was stopped).
        fn withdraw(self: &Arc<Self>, seq: u64) {
            let mut state = lock(&self.state);
            let before = state.queue.len();
            state.queue.retain(|w| w.seq != seq);
            if state.queue.len() != before && state.shown.as_ref().is_some_and(|s| s.seq == seq) {
                state.shown = None;
                self.show_next(&mut state);
            }
        }

        pub fn prompt(&self) -> Option<PasswordPrompt> {
            lock(&self.state).shown.as_ref().map(|s| self.view(s))
        }

        /// Is `id` the question waiting for an answer now?
        pub fn is_open(&self, id: &str) -> bool {
            lock(&self.state).shown.as_ref().is_some_and(|s| s.id == id && !s.checking)
        }

        /// Hands the password to the `sudo` that asked, once. False when that
        /// question is no longer open.
        pub fn answer(self: &Arc<Self>, id: &str, password: &[u8]) -> bool {
            let sudo = {
                let mut state = lock(&self.state);
                if !state.shown.as_ref().is_some_and(|s| s.id == id && !s.checking) {
                    return false;
                }
                let Some(mut waiting) = state.queue.pop_front() else { return false };
                let sent = waiting.stream.write_all(password).is_ok();
                let _ = waiting.stream.shutdown(Shutdown::Both);
                let Some(shown) = state.shown.as_mut() else { return false };
                if !sent {
                    state.shown = None;
                    self.show_next(&mut state);
                    return false;
                }
                shown.checking = true;
                let view = self.view(shown);
                let sudo = shown.sudo;
                self.events.changed(Some(view));
                sudo
            };
            let me = self.clone();
            let id = id.to_string();
            std::thread::Builder::new().name("askpass-watch".into()).spawn(move || me.watch(&id, sudo)).expect("a thread starts");
            true
        }

        /// Nothing says a password was right: `sudo` asks again, or goes on to
        /// its command. Gone, or running it, and the field leaves.
        fn watch(self: Arc<Self>, id: &str, sudo: u32) {
            let since = Instant::now();
            // The helper itself (still leaving) and PAM's checker are not the command.
            let helper: String = self.trust.helper.file_name().map(|n| n.to_string_lossy().chars().take(15).collect()).unwrap_or_default();
            loop {
                std::thread::sleep(CHECK_EVERY);
                let runs_the_command = || {
                    fs::read_dir("/proc").into_iter().flatten().flatten().any(|entry| {
                        entry.file_name().to_str().and_then(|n| n.parse().ok()).and_then(stat_of).is_some_and(|(parent, name)| parent == sudo && name != helper && name != "unix_chkpwd")
                    })
                };
                let over = stat_of(sudo).is_none() || runs_the_command() || since.elapsed() > CHECK_FOR;
                let mut state = lock(&self.state);
                // Replaced meanwhile by the next question, or closed.
                if !state.shown.as_ref().is_some_and(|s| s.id == id && s.checking) {
                    return;
                }
                if over {
                    state.shown = None;
                    self.show_next(&mut state);
                    return;
                }
            }
        }

        /// The run is over: every waiting helper is refused and the socket goes.
        pub fn close(&self) {
            if self.closed.swap(true, Ordering::AcqRel) {
                return;
            }
            let had = {
                let mut state = lock(&self.state);
                for waiting in state.queue.drain(..) {
                    let _ = waiting.stream.shutdown(Shutdown::Both);
                }
                state.shown.take().is_some()
            };
            if had {
                self.events.changed(None);
            }
            // Wakes the accepting thread, which sees `closed` and leaves.
            let _ = UnixStream::connect(self.folder.join("s"));
            let _ = fs::remove_dir_all(&self.folder);
        }
    }
}
