//! What the Mac administrator service does with a connection (CHAT-RUN-06),
//! built from its own Swift sources with `services/admin-mac/bench.swift` for a
//! window: who gets one, what it shows, and how long a silent caller is waited
//! for. On a Mac the caller is checked by its code signature; on Linux by the
//! stand-in of `caller.swift`. Skipped where there is no Swift compiler.
#![cfg(unix)]

use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::time::{Duration, Instant};

struct Service {
    child: Child,
    dir: PathBuf,
    program: PathBuf,
}

impl Drop for Service {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn output_of(command: &mut Command) -> String {
    let out = command.output().unwrap();
    assert!(out.status.success(), "{command:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

/// `pinned`: serve only the bench's own program, as the installed service
/// serves only the server. Otherwise serve whoever connects.
fn start(name: &str, pinned: bool) -> Option<Service> {
    let mac = cfg!(target_os = "macos");
    let compiler: &[&str] = if mac { &["xcrun", "swiftc"] } else { &["swiftc"] };
    if !mac && Command::new("swiftc").arg("--version").output().is_err() {
        eprintln!("skipped: no swiftc on this machine");
        return None;
    }
    let dir = std::env::temp_dir().join(format!("adm-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let dir = dir.canonicalize().unwrap();
    let sources = Path::new(env!("CARGO_MANIFEST_DIR")).join("../services/admin-mac");
    let program = dir.join("bench");
    output_of(Command::new(compiler[0]).args(&compiler[1..]).arg("-parse-as-library").args(["request.swift", "caller.swift", "bench.swift"].map(|f| sources.join(f))).arg("-o").arg(&program));
    let requirement = match (pinned, mac) {
        (false, _) => "any".to_string(),
        (true, false) => program.to_string_lossy().into_owned(),
        (true, true) => {
            output_of(Command::new("codesign").args(["--force", "--sign", "-", "--options", "runtime"]).arg(&program));
            let shown = output_of(Command::new("codesign").args(["-d", "-r-"]).arg(&program));
            shown.lines().find_map(|l| l.split_once("designated => ")).expect("a designated requirement").1.to_string()
        }
    };
    let child = Command::new(&program).arg("serve").arg(dir.join("s")).arg(requirement).arg(dir.join("windows")).spawn().unwrap();
    let service = Service { child, dir, program };
    let deadline = Instant::now() + Duration::from_secs(10);
    while !service.dir.join("s").exists() {
        assert!(Instant::now() < deadline, "the service did not start");
        std::thread::sleep(Duration::from_millis(20));
    }
    Some(service)
}

impl Service {
    fn connect(&self) -> UnixStream {
        let stream = UnixStream::connect(self.dir.join("s")).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
        stream
    }

    /// The bench's own program asking, as the server would: the frames it got.
    fn call(&self, cwd: &str, command: &str) -> String {
        output_of(Command::new(&self.program).arg("call").arg(self.dir.join("s")).args([cwd, command]))
    }

    /// The text of every window opened so far.
    fn windows(&self) -> Vec<String> {
        let log = std::fs::read_to_string(self.dir.join("windows")).unwrap_or_default();
        log.split_terminator('\u{1e}').map(String::from).collect()
    }
}

/// The service itself, which only a Mac can compile.
#[cfg(target_os = "macos")]
#[test]
fn the_service_builds() {
    let program = std::env::temp_dir().join(format!("adm-build-{}", std::process::id()));
    let sources = Path::new(env!("CARGO_MANIFEST_DIR")).join("../services/admin-mac");
    output_of(Command::new("xcrun").args(["swiftc", "-parse-as-library"]).args(["request.swift", "caller.swift", "topics-admin.swift"].map(|f| sources.join(f))).arg("-o").arg(&program));
    let _ = std::fs::remove_file(program);
}

/// This test process is not the server: it writes all a server would, and must
/// get nothing back.
#[test]
fn only_the_server_gets_a_window() {
    let Some(service) = start("who", true) else { return };
    let mut stranger = service.connect();
    let mut request = vec![0u8; 16];
    request.extend_from_slice(b"/tmp\0id\0");
    let _ = stranger.write_all(&request);
    let mut answer = Vec::new();
    let _ = stranger.read_to_end(&mut answer);
    assert!(answer.is_empty(), "a stranger was answered: {answer:?}");
    assert!(service.windows().is_empty(), "a stranger opened a window: {:?}", service.windows());

    let frames = service.call("/tmp", "id");
    assert!(frames.contains("A \n") && frames.contains("O ran:id") && frames.contains("X 0"), "{frames}");
    assert_eq!(service.windows().len(), 1);
}

#[test]
fn a_request_written_without_the_challenge_opens_nothing() {
    let Some(service) = start("challenge", false) else { return };
    let mut caller = service.connect();
    caller.write_all(b"0123456789abcdef/tmp\0id\0").unwrap();
    let mut answer = Vec::new();
    let _ = caller.read_to_end(&mut answer);
    assert!(service.windows().is_empty(), "{:?}", service.windows());
}

#[test]
fn the_command_comes_first_and_is_refused_when_it_does_not_fit() {
    let Some(service) = start("fits", false) else { return };
    assert!(service.call("/tmp", "id -u").contains("A \n"));
    assert_eq!(service.windows(), ["run as administrator:\nid -u\n\nin folder /tmp"]);

    let long_folder = format!("/{}", "a".repeat(4000));
    let long_command = format!("echo {}", "x".repeat(1200));
    let tall_command = format!("true{}rm -rf /x", "\n".repeat(60));
    // Short of the length limit, past the rows: words move down whole, and
    // these letters take twice the room.
    let wordy_command = "aaaaaaaaaaaaaaaa ".repeat(24);
    let wide_command = format!("echo {}", "W".repeat(350));
    // What may hide the tail is refused however short: a sign that takes four
    // columns, a tab, a letter of another alphabet, one that shows nothing.
    let cuneiform = format!("echo {}; sudo id", "\u{12219}".repeat(410));
    let refused = [(long_folder.as_str(), "id"), ("/tmp", long_command.as_str()), ("/tmp", tall_command.as_str()), ("/tmp", wordy_command.as_str()), ("/tmp", wide_command.as_str()), ("/tmp", cuneiform.as_str()), ("/tmp", "echo \u{6f22}"), ("/tmp", "echo a\tid"), ("/tmp", "echo \u{202e}di"), ("/tmp/citt\u{e0}", "id")];
    for (cwd, command) in refused {
        let frames = service.call(cwd, command);
        assert!(frames.contains("R \n") && !frames.contains("A \n"), "{frames}");
        assert!(frames.contains("cannot show all of this command"), "{frames}");
    }
    assert_eq!(service.windows().len(), 1, "a window was opened for what it cannot show");

    // At the limit it is shown: 17 rows of command and the 3 of the frame.
    assert!(service.call("/tmp", &["true"; 17].join("\n")).contains("A \n"));
    let over = service.call("/tmp", &["true"; 18].join("\n"));
    assert!(over.contains("R \n"), "{over}");
}

#[test]
fn a_silent_caller_is_dropped_and_the_next_one_is_served() {
    let Some(service) = start("silent", false) else { return };
    let mut silent = service.connect();
    let mut challenge = [0u8; 21];
    silent.read_exact(&mut challenge).unwrap();
    let began = Instant::now();
    let mut next = service.connect();
    next.read_exact(&mut challenge).expect("the next caller was never served");
    assert!(began.elapsed() < Duration::from_secs(9), "waited {:?}", began.elapsed());

    // A byte now and then buys no more time.
    let began = Instant::now();
    while next.write_all(b"a").is_ok() && began.elapsed() < Duration::from_secs(12) {
        std::thread::sleep(Duration::from_millis(500));
    }
    assert!(began.elapsed() < Duration::from_secs(9), "a trickle held the service for {:?}", began.elapsed());
}

/// A Stop hangs up while the question is on screen: the window goes at once,
/// and the next request is not left behind it.
#[test]
fn a_server_that_hangs_up_takes_the_window_off_the_screen() {
    let Some(service) = start("stop", false) else { return };
    let mut server = service.connect();
    let mut challenge = [0u8; 21];
    server.read_exact(&mut challenge).unwrap();
    server.write_all(&[&challenge[5..], b"/tmp\0echo left open\0"].concat()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while service.windows().is_empty() {
        assert!(Instant::now() < deadline, "no window opened");
        std::thread::sleep(Duration::from_millis(20));
    }

    let began = Instant::now();
    drop(server);
    assert!(service.call("/tmp", "id").contains("A \n"), "the next request was not served");
    assert!(began.elapsed() < Duration::from_secs(5), "the window held the service for {:?}", began.elapsed());
    assert!(service.dir.join("windows.withdrawn").exists(), "the window was not told");
}

/// `~` in the command is the home of the person at the Mac, read from their
/// uid: never root's, and nothing the request or the environment says.
#[test]
fn the_command_runs_with_the_home_of_the_person() {
    let Some(service) = start("home", false) else { return };
    // SAFETY: the record is read before anything else asks for another.
    let (uid, home) = unsafe {
        let uid = libc::getuid();
        let record = libc::getpwuid(uid);
        assert!(!record.is_null());
        (uid, std::ffi::CStr::from_ptr((*record).pw_dir).to_string_lossy().into_owned())
    };
    let shown = output_of(Command::new(&service.program).env("HOME", "/nowhere").args(["environment", &uid.to_string()]));
    assert_eq!(shown, format!("PATH=/usr/bin:/bin:/usr/sbin:/sbin\nHOME={home}\n"));
}
