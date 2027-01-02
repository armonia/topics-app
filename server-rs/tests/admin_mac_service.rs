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

#[path = "support/fake_passkey.rs"]
mod fake_passkey;
use fake_passkey::{admin_challenge, Assertion, FakePasskey, VERIFIED};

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
    start_for(name, pinned, 60)
}

/// `seconds`: how long a confirmation from a phone is waited for.
fn start_for(name: &str, pinned: bool, seconds: u32) -> Option<Service> {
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
    output_of(Command::new(compiler[0]).args(&compiler[1..]).arg("-parse-as-library").args(["request.swift", "passkey.swift", "caller.swift", "bench.swift"].map(|f| sources.join(f))).arg("-o").arg(&program));
    let requirement = match (pinned, mac) {
        (false, _) => "any".to_string(),
        (true, false) => program.to_string_lossy().into_owned(),
        (true, true) => {
            output_of(Command::new("codesign").args(["--force", "--sign", "-", "--options", "runtime"]).arg(&program));
            let shown = output_of(Command::new("codesign").args(["-d", "-r-"]).arg(&program));
            shown.lines().find_map(|l| l.split_once("designated => ")).expect("a designated requirement").1.to_string()
        }
    };
    let child = Command::new(&program).arg("serve").arg(dir.join("s")).arg(requirement).arg(dir.join("windows")).arg(dir.join("passkeys")).arg(seconds.to_string()).spawn().unwrap();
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
    output_of(Command::new("xcrun").args(["swiftc", "-parse-as-library"]).args(["request.swift", "passkey.swift", "caller.swift", "topics-admin.swift"].map(|f| sources.join(f))).arg("-o").arg(&program));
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
    caller.write_all(b"0123456789abcdefwindow\0/tmp\0id\0").unwrap();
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

    // At the limit it is shown: 16 rows of command and the 4 of the frame.
    assert!(service.call("/tmp", &["true"; 16].join("\n")).contains("A \n"));
    let over = service.call("/tmp", &["true"; 17].join("\n"));
    assert!(over.contains("R \n"), "{over}");
}

/// @covers CHAT-RUN-06
#[test]
fn a_long_command_says_to_read_it_in_topics_first() {
    let Some(service) = start("long", false) else { return };
    let fits = ["true"; 5].join("\n");
    let long = ["true"; 6].join("\n");
    assert!(service.call("/tmp", &fits).contains("A \n"));
    assert!(service.call("/tmp", &long).contains("A \n"));
    let windows = service.windows();
    assert_eq!(windows[0], format!("run as administrator:\n{fits}\n\nin folder /tmp"));
    assert_eq!(windows[1], format!("run as administrator (long):\nread it all in Topics first.\n{long}\n\nin folder /tmp"));
}

/// The program left behind keeps the command's output open: the run still ends
/// with the command, and the next caller is answered.
/// @covers CHAT-RUN-06
#[test]
fn a_program_left_in_the_background_holds_nobody_up() {
    let Some(service) = start("left", false) else { return };
    let began = Instant::now();
    let first = service.call("/tmp", "sh:sleep 15 & echo $!");
    let took = began.elapsed();
    let left = first.lines().find_map(|l| l.strip_prefix("O ")).expect("the pid of what was left").trim().to_string();
    let alive = Command::new("kill").args(["-0", &left]).status().unwrap().success();
    let next = service.call("/tmp", "sh:echo answered");
    let _ = Command::new("kill").arg(&left).status();
    assert!(first.contains("X 0") && took < Duration::from_secs(10), "waited {took:?}: {first}");
    assert!(alive, "the program left behind was killed");
    assert!(next.contains("O answered") && next.contains("X 0"), "{next}");
}

/// The command ends with its last output still in the pipe: a caller that reads
/// slowly gets all of it, not what fits in the last moments.
/// @covers CHAT-RUN-06
#[test]
fn a_slow_reader_gets_everything_the_command_printed() {
    let Some(service) = start("slow", false) else { return };
    let mut server = service.connect();
    let (_, challenge) = frame(&mut server).unwrap();
    // More than the socket and the pipe hold together, on Linux too.
    let command = b"window\0/tmp\0sh:head -c 600000 /dev/zero | tr '\\0' x\0";
    server.write_all(&[&challenge[..], command].concat()).unwrap();
    let mut got = 0;
    let mut code = String::new();
    while let Some((kind, data)) = frame(&mut server) {
        match kind {
            'O' => got += data.len(),
            'X' => code = String::from_utf8_lossy(&data).into_owned(),
            _ => {}
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    assert_eq!((got, code.as_str()), (600_000, "0"));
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
    server.write_all(&[&challenge[5..], b"window\0/tmp\0echo left open\0"].concat()).unwrap();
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

const ORIGIN: &str = "https://mac.example:3333";

/// What root writes to let a phone confirm.
fn switch_on(service: &Service) {
    std::fs::write(service.dir.join("person-phone-run"), "on\n").unwrap();
}

fn frame(stream: &mut UnixStream) -> Option<(char, Vec<u8>)> {
    let mut header = [0u8; 5];
    stream.read_exact(&mut header).ok()?;
    let mut data = vec![0; u32::from_be_bytes(header[1..].try_into().unwrap()) as usize];
    stream.read_exact(&mut data).ok()?;
    Some((header[0] as char, data))
}

/// One confirmation from a phone, spoken to the service as a server would, even
/// a deceived one: `sign` gets the nonce the service chose. The frames that came
/// after it, `type text` each.
fn from_phone(service: &Service, cwd: &str, command: &str, sign: impl FnOnce(&str) -> Option<Assertion>) -> (String, String) {
    let mut server = service.connect();
    let (kind, challenge) = frame(&mut server).unwrap();
    assert_eq!(kind, 'C');
    server.write_all(&[&challenge[..], format!("phone\0{cwd}\0{command}\0").as_bytes()].concat()).unwrap();
    let mut said = String::new();
    let mut nonce = String::new();
    while let Some((kind, data)) = frame(&mut server) {
        if kind == 'N' {
            nonce = data.iter().map(|b| format!("{b:02x}")).collect();
            break;
        }
        said += &format!("{kind} {}\n", String::from_utf8_lossy(&data));
    }
    if !nonce.is_empty() {
        if let Some(a) = sign(&nonce) {
            let texts = format!("{}\0{}\0{}\0{}\0", a.credential_id, a.authenticator_data, a.client_data, a.signature);
            // Too late is a closed connection.
            let _ = server.write_all(texts.as_bytes());
        }
    }
    while let Some((kind, data)) = frame(&mut server) {
        said += &format!("{kind} {}\n", String::from_utf8_lossy(&data));
    }
    (nonce, said)
}

fn ran(said: &str) -> bool {
    said.contains("A \n") || said.contains("ran:")
}

/// The service checks the signature itself, against the passkeys it reads from
/// its own file: a server that says "the person confirmed" runs nothing.
#[test]
fn a_phone_signature_is_verified_by_the_service_itself() {
    let Some(service) = start("phone", false) else { return };
    let phone = FakePasskey::new(7, "mac.example");
    std::fs::write(service.dir.join("passkeys"), phone.entry(ORIGIN) + "\n").unwrap();
    let signed = |nonce: &str, cwd: &str, command: &str| phone.sign(&admin_challenge(nonce, cwd, command), ORIGIN, VERIFIED);

    // Off until root says otherwise: no number is even given out.
    let (nonce, said) = from_phone(&service, "/tmp", "id -u", |n| Some(signed(n, "/tmp", "id -u")));
    assert!(nonce.is_empty() && !ran(&said) && said.contains("is off on this Mac"), "no switch: {said}");
    switch_on(&service);

    let mut good = None;
    let (first, said) = from_phone(&service, "/tmp", "id -u", |nonce| {
        good = Some(signed(nonce, "/tmp", "id -u"));
        good.clone()
    });
    assert!(said.contains("A \n") && said.contains("O ran:id -u") && said.contains("X 0"), "{said}");

    // The same signature again: the service asked another nonce.
    let (second, said) = from_phone(&service, "/tmp", "id -u", |_| good.clone());
    assert_ne!(first, second, "a nonce was given twice");
    assert!(!ran(&said) && said.contains("R \n"), "used twice: {said}");

    for (why, sign) in [
        ("another command", Box::new(|n: &str| signed(n, "/tmp", "id -g")) as Box<dyn Fn(&str) -> Assertion + '_>),
        ("another folder", Box::new(|n: &str| signed(n, "/var", "id -u"))),
        ("another passkey", Box::new(|n: &str| FakePasskey::new(9, "mac.example").sign(&admin_challenge(n, "/tmp", "id -u"), ORIGIN, VERIFIED))),
        ("no user verification", Box::new(|n: &str| phone.sign(&admin_challenge(n, "/tmp", "id -u"), ORIGIN, 0x01))),
        ("another origin", Box::new(|n: &str| phone.sign(&admin_challenge(n, "/tmp", "id -u"), "https://evil.example", VERIFIED))),
        ("another port of the same host", Box::new(|n: &str| phone.sign(&admin_challenge(n, "/tmp", "id -u"), "https://mac.example:8443", VERIFIED))),
        ("another scheme", Box::new(|n: &str| phone.sign(&admin_challenge(n, "/tmp", "id -u"), "http://mac.example:3333", VERIFIED))),
        ("a frame of another site", Box::new(|n: &str| phone.sign_client(&admin_challenge(n, "/tmp", "id -u"), ORIGIN, VERIFIED, r#","crossOrigin":true"#))),
        ("a signature of something else", Box::new(|n: &str| {
            let mut a = signed(n, "/tmp", "id -u");
            a.signature = signed(n, "/tmp", "id -g").signature;
            a
        })),
    ] {
        let (_, said) = from_phone(&service, "/tmp", "id -u", |n| Some(sign(n)));
        assert!(!ran(&said) && said.contains("R \n"), "{why}: {said}");
    }
    assert!(service.windows().is_empty(), "a window was opened for a phone: {:?}", service.windows());

    // The rules of the window hold: what it could not show is not signed for.
    let (nonce, said) = from_phone(&service, "/tmp", "echo a\tid", |_| None);
    assert!(nonce.is_empty() && said.contains("cannot show all of this command") && !ran(&said), "{said}");

    // A switch anybody can write, or that says something else, is no switch.
    use std::os::unix::fs::PermissionsExt;
    let switch = service.dir.join("person-phone-run");
    for (why, text, mode) in [("open to all", "on\n", 0o666), ("another word", "yes\n", 0o644)] {
        std::fs::write(&switch, text).unwrap();
        std::fs::set_permissions(&switch, std::fs::Permissions::from_mode(mode)).unwrap();
        let (nonce, said) = from_phone(&service, "/tmp", "id -u", |n| Some(signed(n, "/tmp", "id -u")));
        assert!(nonce.is_empty() && !ran(&said), "{why}: {said}");
    }
    std::fs::remove_file(&switch).unwrap();
    switch_on(&service);
    std::fs::set_permissions(&switch, std::fs::Permissions::from_mode(0o644)).unwrap();

    // A passkey written without its origin confirms nothing here.
    let old = phone.entry(ORIGIN);
    std::fs::write(service.dir.join("passkeys"), old.rsplit_once(':').unwrap().0).unwrap();
    let (_, said) = from_phone(&service, "/tmp", "id -u", |n| Some(signed(n, "/tmp", "id -u")));
    assert!(!ran(&said), "a passkey with no origin: {said}");
    std::fs::write(service.dir.join("passkeys"), phone.entry(ORIGIN) + "\n").unwrap();

    // A file anybody can write says nothing about who the person is.
    std::fs::set_permissions(service.dir.join("passkeys"), std::fs::Permissions::from_mode(0o666)).unwrap();
    let (_, said) = from_phone(&service, "/tmp", "id -u", |n| Some(signed(n, "/tmp", "id -u")));
    assert!(!ran(&said), "an open file was trusted: {said}");
    std::fs::remove_file(service.dir.join("passkeys")).unwrap();
    let (_, said) = from_phone(&service, "/tmp", "id -u", |n| Some(signed(n, "/tmp", "id -u")));
    assert!(!ran(&said), "with no passkey at all: {said}");
}

#[test]
fn a_late_signature_runs_nothing() {
    let Some(service) = start_for("late", false, 1) else { return };
    let phone = FakePasskey::new(7, "mac.example");
    std::fs::write(service.dir.join("passkeys"), phone.entry(ORIGIN) + "\n").unwrap();
    switch_on(&service);
    let (_, said) = from_phone(&service, "/tmp", "id", |nonce| {
        std::thread::sleep(Duration::from_millis(2000));
        Some(phone.sign(&admin_challenge(nonce, "/tmp", "id"), ORIGIN, VERIFIED))
    });
    assert!(!ran(&said) && said.contains("R \n") && said.contains("Not confirmed"), "{said}");
}
