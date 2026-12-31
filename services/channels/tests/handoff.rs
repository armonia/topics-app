//! The state handoff (`cutover.sh pack` / `unpack`) in both directions between macOS and Linux, and the single-instance
//! lock. Each test runs in a temporary HOME with a fake `launchctl` and `systemctl` in front of PATH: never the real
//! service. The system is forced with `JC_OS`, so the same tests pass on both systems.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");
/// A relay as the examples write it: the remote path relative to the home, where a non-interactive ssh runs
const RELAY: &str = r#"["ssh","main-node",".local/bin/jarvis-channels","send-to"]"#;

struct Machine {
    root: PathBuf,
    os: &'static str,
}

/// Removes the `jc-handoff-*-<pid>` folders left by earlier runs whose process is gone. Drop cleans up after a test
/// that ends, even in a panic, but a run killed from outside (a timeout, a cut turn, SIGKILL) never reaches Drop: every
/// machine in flight at that moment stayed in the temp dir, 100-300 MB each. Runs once per test process.
fn sweep_dead_runs() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) else { return };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let Some(rest) = name.strip_prefix("jc-handoff-") else { continue };
            let Some(pid) = rest.rsplit('-').next().and_then(|p| p.parse::<i32>().ok()) else { continue };
            if pid == std::process::id() as i32 {
                continue;
            }
            // ESRCH = no such process; EPERM means alive under another user, so it stays
            let gone = unsafe { libc::kill(pid, 0) } != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH);
            if gone {
                let _ = std::fs::remove_dir_all(e.path());
            }
        }
    });
}

/// Removes a folder when it goes out of scope, panic included.
struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A service started by a test: killed and reaped when it goes out of scope, so a failed assert never leaves it running
/// and writing into a folder that the cleanup has just removed.
struct Running(std::process::Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Machine {
    fn new(tag: &str, os: &'static str) -> Machine {
        sweep_dead_runs();
        let root = std::env::temp_dir().join(format!("jc-handoff-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let script = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/tools/cutover.sh")).unwrap();
        for d in ["repo/tools", "repo/scripts", "repo/target/release", "fakebin", "brew", "home"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        std::fs::write(root.join("repo/tools/cutover.sh"), script).unwrap();
        // pack and mac-role migrate jobs.json with the script that sits next to tools/ in the repo
        std::fs::copy(concat!(env!("CARGO_MANIFEST_DIR"), "/scripts/cron-host-migrate.py"), root.join("repo/scripts/cron-host-migrate.py")).unwrap();
        std::fs::copy(concat!(env!("CARGO_MANIFEST_DIR"), "/scripts/principale-manifest.py"), root.join("repo/scripts/principale-manifest.py")).unwrap();
        for f in ["wall.mjs", "bridge.mjs", "quadra.mjs", "egress.mjs", "guest-policy.mjs", "broker.mjs", "run-client.mjs", "guest-paths.py"] {
            std::fs::copy(format!("{}/tools/{f}", env!("CARGO_MANIFEST_DIR")), root.join("repo/tools").join(f)).unwrap();
        }
        // the wall's test that `install` runs on the Mac before changing anything: a green stand-in (the real one needs
        // sandbox-exec; riavvio.rs `install_refuses_when_the_wall_test_is_red` covers the red one), and node from the
        // PATH of whoever runs the tests, linked where the bare PATH of the script finds it
        std::fs::write(root.join("repo/tools").join("wall.test.mjs"), "process.exit(0);\n").unwrap();
        let node = String::from_utf8(Command::new("/bin/sh").args(["-c", "command -v node"]).output().unwrap().stdout).unwrap();
        assert!(!node.trim().is_empty(), "the install tests need node on the PATH");
        std::os::unix::fs::symlink(node.trim(), root.join("fakebin/node")).unwrap();
        let new = root.join("repo/target/release/jarvis-channels");
        std::fs::hard_link(BIN, &new).or_else(|_| std::fs::copy(BIN, &new).map(|_| ())).unwrap();
        // stateful: after a stop the service has no pid until a restart; FAKE_NOSTOP simulates a stop that does not work
        let fake = "#!/bin/sh\necho \"$@\" >> \"$FAKE_LOG\"\ncase \"$*\" in\n*disable*|*bootout*) [ -n \"${FAKE_NOSTOP:-}\" ] || touch \"$FAKE_LOG.stopped\"; [ ! -e \"$FAKE_ARCHIVE\" ] || echo STOP-AFTER-ARCHIVE >> \"$FAKE_LOG\" ;;\n*restart*|*kickstart*) rm -f \"$FAKE_LOG.stopped\" ;;\nesac\nif [ ! -e \"$FAKE_LOG.stopped\" ]; then\n[ \"$1\" != list ] || printf '4242\\t0\\tcom.jarvis.channels\\n'\n[ \"$2\" != show ] || echo 4242\nfi\nexit 0\n";
        for n in ["launchctl", "systemctl", "loginctl"] {
            std::fs::write(root.join("fakebin").join(n), fake).unwrap();
            std::fs::set_permissions(root.join("fakebin").join(n), std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        // the probe of a SYSTEM unit of the same name (JC_SYSTEMCTL_SYSTEM) is a command of its own: its calls never reach the
        // service log, and it answers what FAKE_SYSTEM_ENABLED / FAKE_SYSTEM_ACTIVE say (nothing by default: no such unit)
        exe(&root.join("fakebin/systemctl-system"), "#!/bin/sh\ncase \"$1\" in\nis-enabled) printf '%s' \"${FAKE_SYSTEM_ENABLED:-}\" ;;\nis-active) printf '%s' \"${FAKE_SYSTEM_ACTIVE:-}\" ;;\nesac\nexit 0\n");
        // the Keychain of macOS: a secret exists when its file sits in $FAKE_KEYCHAIN/<service>/<account>; the real one is never asked
        exe(&root.join("fakebin/security"), "#!/bin/sh\ns=; a=\nwhile [ $# -gt 0 ]; do case \"$1\" in -s) s=$2; shift ;; -a) a=$2; shift ;; esac; shift; done\n[ -s \"$FAKE_KEYCHAIN/$s/$a\" ]\n");
        Machine { root, os }
    }

    /// The secret the seeded config.json asks for (`keychain:svc/acc`), where this system keeps it.
    fn give_secret(&self) {
        let p = if self.os == "Darwin" { self.root.join("keychain/svc/acc") } else { self.data().join("secrets/svc/acc") };
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, "s3cr3t\n").unwrap();
    }

    fn data(&self) -> PathBuf {
        if self.os == "Darwin" {
            self.root.join("home/Library/Application Support/jarvis-channels")
        } else {
            self.root.join("home/.local/share/jarvis-channels")
        }
    }

    fn run(&self, args: &[&str]) -> Output {
        self.run_env(args, &[])
    }

    fn run_env(&self, args: &[&str], extra: &[(&str, &str)]) -> Output {
        Command::new("/bin/sh")
            .arg(self.root.join("repo/tools/cutover.sh"))
            .args(args)
            .env_clear()
            .env("HOME", self.root.join("home"))
            .env("PATH", format!("{}:/usr/bin:/bin:/usr/sbin:/sbin", self.root.join("fakebin").display()))
            .env("JC_OS", self.os)
            .env("JC_BREW_BIN", self.root.join("brew"))
            .env("JC_SIGN_ID", "none")
            .env("JC_HEALTH_CMD", "true")
            .env("FAKE_LOG", self.root.join("service.log"))
            .env("FAKE_KEYCHAIN", self.root.join("keychain"))
            .env("JC_SYSTEMCTL_SYSTEM", self.root.join("fakebin/systemctl-system"))
            .env("FAKE_ARCHIVE", self.root.join("state.tar.gz"))
            // these tests move the channels folder alone; tests/manifest.rs drives the manifest (an empty value turns
            // this off)
            .env("JC_PACK_NO_MANIFEST", "test of the channels folder alone")
            .envs(extra.iter().copied())
            .output()
            .unwrap()
    }

    fn install(&self) -> Output {
        let new = self.root.join("repo/target/release/jarvis-channels");
        self.run_env(&["install"], &[("JC_NEW", new.to_str().unwrap())])
    }

    fn log(&self) -> String {
        std::fs::read_to_string(self.root.join("service.log")).unwrap_or_default()
    }

    /// A state like the real one: two sqlite databases, the config with a secret reference, a media file.
    fn seed(&self) {
        let d = self.data();
        std::fs::create_dir_all(d.join("media")).unwrap();
        for (db, table) in [("channels.sqlite", "outbox"), ("whatsapp.db", "device")] {
            let ok = Command::new("sqlite3").arg(d.join(db)).arg(format!("create table {table}(id integer primary key, v text); insert into {table}(v) values ('uno'),('due');")).status().unwrap();
            assert!(ok.success());
        }
        std::fs::write(d.join("config.json"), "{\"token\": \"keychain:svc/acc\"}").unwrap();
        std::fs::write(d.join("jobs.json"), "[]").unwrap();
        std::fs::write(d.join("media/a.bin"), [0u8, 1, 2, 255]).unwrap();
        std::fs::write(d.join("service.env"), format!("JARVIS_QUADRA_URL=https://example.invalid\nLOCAL_DIR={}/x\n", self.root.join("home").display())).unwrap();
    }

    fn assert_ok(out: &Output) {
        assert!(out.status.success(), "{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    }
}

fn exe(p: &Path, body: &str) {
    std::fs::write(p, body).unwrap();
    std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap();
}

impl Drop for Machine {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn dump(db: &Path) -> String {
    let out = Command::new("sqlite3").arg(db).arg(".dump").output().unwrap();
    String::from_utf8_lossy(&out.stdout).into_owned()
}

/// The unpacked state equals the packed one, byte for byte on the files and row for row on the databases.
fn same_state(a: &Path, b: &Path) {
    for f in ["config.json", "jobs.json", "media/a.bin"] {
        assert_eq!(std::fs::read(a.join(f)).unwrap(), std::fs::read(b.join(f)).unwrap(), "{f}");
    }
    for f in ["channels.sqlite", "whatsapp.db"] {
        assert_eq!(dump(&a.join(f)), dump(&b.join(f)), "{f}");
    }
}

fn roundtrip(from: &'static str, to: &'static str) {
    let a = Machine::new(&format!("{from}-a"), from);
    let b = Machine::new(&format!("{to}-b"), to);
    a.seed();
    let archive = a.root.join("state.tar.gz");
    Machine::assert_ok(&a.run(&["pack", archive.to_str().unwrap()]));
    b.give_secret();
    Machine::assert_ok(&b.run_env(&["unpack", archive.to_str().unwrap()], &[("JC_ALLOW_HOT_ARCHIVE", "1")]));
    same_state(&a.data(), &b.data());
    // the service environment travels, with the home of the origin rewritten to the home of the target
    let env = std::fs::read_to_string(b.data().join("service.env")).unwrap();
    assert!(env.contains("JARVIS_QUADRA_URL=https://example.invalid"), "{env}");
    assert!(env.contains(&format!("LOCAL_DIR={}/x", b.root.join("home").display())), "{env}");
    // and the target starts its own service, never the origin's
    let started = if to == "Darwin" { b.log().contains("kickstart") } else { b.log().contains("restart jarvis-channels.service") };
    assert!(started, "{}", b.log());
    assert!(a.log().is_empty(), "the origin is not touched by a hot pack: {}", a.log());
    // the way back: the target packs, a fresh machine of the first system unpacks, same state again
    let back = b.root.join("back.tar.gz");
    Machine::assert_ok(&b.run(&["pack", back.to_str().unwrap()]));
    let c = Machine::new(&format!("{from}-c"), from);
    c.give_secret();
    Machine::assert_ok(&c.run_env(&["unpack", back.to_str().unwrap()], &[("JC_ALLOW_HOT_ARCHIVE", "1")]));
    same_state(&a.data(), &c.data());
}

#[test]
fn state_round_trips_from_macos_to_linux_and_back() {
    roundtrip("Darwin", "Linux");
}

#[test]
fn state_round_trips_from_linux_to_macos_and_back() {
    roundtrip("Linux", "Darwin");
}

#[test]
fn unpack_refuses_a_corrupted_archive_and_starts_nothing() {
    let a = Machine::new("corrupt-a", "Linux");
    let b = Machine::new("corrupt-b", "Linux");
    b.give_secret();
    a.seed();
    let archive = a.root.join("state.tar.gz");
    Machine::assert_ok(&a.run(&["pack", archive.to_str().unwrap()]));
    // unpack the archive by hand, flip one byte of a file, repack with the old manifest
    let t = a.root.join("tamper");
    std::fs::create_dir_all(&t).unwrap();
    assert!(Command::new("tar").args(["-xzf"]).arg(&archive).arg("-C").arg(&t).status().unwrap().success());
    std::fs::write(t.join("jarvis-channels/jobs.json"), "[1]").unwrap();
    let bad = a.root.join("bad.tar.gz");
    assert!(Command::new("tar").args(["-czf"]).arg(&bad).arg("-C").arg(&t).arg("jarvis-channels").status().unwrap().success());
    let out = b.run_env(&["unpack", bad.to_str().unwrap()], &[("JC_ALLOW_HOT_ARCHIVE", "1")]);
    assert_eq!(out.status.code(), Some(1), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(String::from_utf8_lossy(&out.stdout).contains("impronta diversa: ./jobs.json"));
    assert!(b.log().is_empty(), "no service is started: {}", b.log());
    assert!(!b.data().join("channels.sqlite").exists());
}

/// The handoff stops the service before copying and keeps this machine off afterwards: two WhatsApp devices never meet.
#[test]
fn handoff_pack_stops_first_and_the_origin_cannot_be_restarted_by_mistake() {
    for os in ["Linux", "Darwin"] {
        let a = Machine::new(&format!("stop-{os}"), os);
        a.seed();
        let archive = a.root.join("state.tar.gz");
        Machine::assert_ok(&a.run(&["pack", "--stop", archive.to_str().unwrap()]));
        let stopped = if os == "Linux" { a.log().contains("disable --now jarvis-channels.service") } else { a.log().contains("bootout") };
        assert!(stopped, "{os}: {}", a.log());
        assert!(a.data().join("handoff-out").exists());
        assert!(archive.exists());
        // the stop came BEFORE the copy: the fake service saw no archive yet when it was stopped
        assert!(!a.log().contains("STOP-AFTER-ARCHIVE"), "{os}: the service was stopped after the copy: {}", a.log());
        // going back to an older binary is refused too, not only install
        let old = a.root.join("old-binary");
        std::fs::copy(BIN, &old).unwrap();
        let back = a.run(&["indietro", old.to_str().unwrap()]);
        assert_eq!(back.status.code(), Some(1), "{os}: {}", String::from_utf8_lossy(&back.stderr));
        assert!(String::from_utf8_lossy(&back.stderr).contains("ha ceduto lo stato"));
        // install puts the new binary in place but starts nothing: the channels are on the other machine now
        let log_before = a.log();
        let again = a.install();
        assert_eq!(again.status.code(), Some(0), "{os}: {}", String::from_utf8_lossy(&again.stderr));
        assert!(String::from_utf8_lossy(&again.stderr).contains("ha ceduto lo stato"));
        assert_eq!(a.log(), log_before, "{os}: no service started after a handoff");
        assert!(a.data().join("handoff-out").exists(), "{os}");
    }
}

/// With a service running on a data folder, a second one on the same folder refuses to start (exit 75) and the first
/// keeps the folder.
#[test]
fn a_second_service_on_the_same_folder_refuses_to_start() {
    sweep_dead_runs();
    let home = std::env::temp_dir().join(format!("jc-handoff-lock-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    let _cleanup = TempDir(home.clone());
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join("config.json"), "{\"turn\": {\"maxSeconds\": 60}}").unwrap();
    let start = || Command::new(BIN).arg("run").env("JARVIS_CHANNELS_HOME", &home).env("JARVIS_HOST_ROLE", "tutti").stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::piped()).spawn().unwrap();
    let first = Running(start());
    // the first holds the lock once instance.lock carries its pid
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    while std::fs::read_to_string(home.join("instance.lock")).unwrap_or_default().trim() != first.0.id().to_string() {
        assert!(std::time::Instant::now() < deadline, "the first service never took the lock");
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    // a probe instance (no real channel) is healthy: `health` exits 0 while it runs
    let health = Command::new(BIN).arg("health").env("JARVIS_CHANNELS_HOME", &home).output().unwrap();
    assert_eq!(health.status.code(), Some(0), "{}{}", String::from_utf8_lossy(&health.stdout), String::from_utf8_lossy(&health.stderr));
    // bounded wait: without the lock the second service would run forever and the test would hang instead of failing
    let mut second_child = start();
    let wait_until = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while second_child.try_wait().unwrap().is_none() && std::time::Instant::now() < wait_until {
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    let _ = second_child.kill();
    let second = second_child.wait_with_output().unwrap();
    drop(first);
    let _ = std::fs::remove_dir_all(&home);
    assert_eq!(second.status.code(), Some(75), "{}", String::from_utf8_lossy(&second.stderr));
    assert!(String::from_utf8_lossy(&second.stderr).contains("non parto"));
}

/// A stop that cannot be proven writes no archive: the service still has a pid, or an instance still holds the folder.
#[test]
fn handoff_pack_refuses_when_the_origin_is_still_running() {
    for os in ["Linux", "Darwin"] {
        // the service manager says it stopped but it did not
        let a = Machine::new(&format!("alive-{os}"), os);
        a.seed();
        let archive = a.root.join("state.tar.gz");
        let out = a.run_env(&["pack", "--stop", archive.to_str().unwrap()], &[("FAKE_NOSTOP", "1")]);
        assert!(!out.status.success(), "{os}: pack at a live service must fail");
        assert!(!archive.exists() && !a.data().join("handoff-out").exists(), "{os}");
        // the service is gone from the manager but a process still holds instance.lock
        let b = Machine::new(&format!("locked-{os}"), os);
        b.seed();
        let mut holder = Command::new("sleep").arg("60").spawn().unwrap();
        std::fs::write(b.data().join("instance.lock"), holder.id().to_string()).unwrap();
        let archive = b.root.join("state.tar.gz");
        let out = b.run(&["pack", "--stop", archive.to_str().unwrap()]);
        let _ = holder.kill();
        let _ = holder.wait();
        assert!(!out.status.success(), "{os}: pack with the lock held must fail");
        assert!(String::from_utf8_lossy(&out.stderr).contains("instance.lock"), "{}", String::from_utf8_lossy(&out.stderr));
        assert!(!archive.exists(), "{os}");
    }
}

/// A hot archive (origin never stopped) is refused by unpack unless declared; a cold one opens without any override.
#[test]
fn unpack_refuses_a_hot_archive_and_opens_a_cold_one() {
    let a = Machine::new("kind-a", "Linux");
    a.seed();
    let hot = a.root.join("hot.tar.gz");
    Machine::assert_ok(&a.run(&["pack", hot.to_str().unwrap()]));
    let b = Machine::new("kind-b", "Linux");
    b.give_secret();
    let out = b.run(&["unpack", hot.to_str().unwrap()]);
    assert_eq!(out.status.code(), Some(1), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(!b.data().join("channels.sqlite").exists() && b.log().is_empty());
    let cold = a.root.join("state.tar.gz");
    Machine::assert_ok(&a.run(&["pack", "--stop", cold.to_str().unwrap()]));
    Machine::assert_ok(&b.run(&["unpack", cold.to_str().unwrap()]));
    same_state(&a.data(), &b.data());
}

/// An archive without a manifest is refused before anything is extracted.
#[test]
fn unpack_refuses_an_archive_without_manifest_before_extracting() {
    let a = Machine::new("nomanifest-a", "Linux");
    let t = a.root.join("t/jarvis-channels");
    std::fs::create_dir_all(&t).unwrap();
    std::fs::write(t.join("config.json"), "{}").unwrap();
    let arc = a.root.join("x.tar.gz");
    assert!(Command::new("tar").arg("-czf").arg(&arc).arg("-C").arg(a.root.join("t")).arg("jarvis-channels").status().unwrap().success());
    let out = a.run(&["unpack", arc.to_str().unwrap()]);
    assert_eq!(out.status.code(), Some(2));
    assert!(!a.data().join("config.json").exists(), "nothing extracted");
}

/// On Linux the unit lets detached rounds survive a restart, and install turns lingering on so the service outlives the
/// login session.
#[test]
fn linux_install_keeps_detached_rounds_alive_and_enables_linger() {
    let a = Machine::new("unit", "Linux");
    Machine::assert_ok(&a.install());
    let unit = std::fs::read_to_string(a.root.join("home/.config/systemd/user/jarvis-channels.service")).unwrap();
    assert!(unit.contains("\nKillMode=process\n"), "{unit}");
    assert!(a.log().contains("enable-linger"), "{}", a.log());
}

// ---- an install whose new binary is not healthy goes back by itself ----

impl Machine {
    /// Puts a fake "new" binary (a script) in the repo build folder, installs it, and returns the output.
    fn install_script(&self, body: &str, extra: &[(&str, &str)]) -> Output {
        let new = self.root.join("repo/target/release/new-binary");
        std::fs::write(&new, body).unwrap();
        std::fs::set_permissions(&new, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut env = vec![("JC_NEW", new.to_str().unwrap()), ("JC_HEALTH_STEP", "0")];
        env.extend(extra.iter().copied());
        self.run_env(&["install"], &env)
    }

    fn service_binary(&self) -> PathBuf {
        self.data().join("jarvis-channels")
    }

    fn previous_copies(&self) -> Vec<PathBuf> {
        let mut v: Vec<PathBuf> = std::fs::read_dir(self.data())
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.file_name().unwrap().to_string_lossy().starts_with("jarvis-channels.prima-"))
            .collect();
        v.sort();
        v
    }
}

// the marker makes it look like a binary that detaches rounds, as every real one does: no wait for a quiet moment
const GOOD_SCRIPT: &str = "#!/bin/sh\n# detach-run\necho good\n";
const NEW_SCRIPT: &str = "#!/bin/sh\necho new\n";

fn said(out: &Output) -> String {
    format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr))
}

/// The service is in place with the good binary, then an install brings one that fails the health check: the machine
/// goes back to the copy it had, says so and exits 1 (the old way left the broken one running).
/// @covers LOSSLESS-07
#[test]
fn an_unhealthy_new_binary_puts_the_previous_one_back() {
    for os in ["Darwin", "Linux"] {
        let a = Machine::new(&format!("back-{os}"), os);
        Machine::assert_ok(&a.install_script(GOOD_SCRIPT, &[]));
        assert_eq!(std::fs::read_to_string(a.service_binary()).unwrap(), GOOD_SCRIPT);
        let out = a.install_script(NEW_SCRIPT, &[("JC_HEALTH_CMD", "false")]);
        assert_eq!(out.status.code(), Some(1), "{os}: {}", said(&out));
        assert!(said(&out).contains("rientrato"), "{os}: {}", said(&out));
        let copies = a.previous_copies();
        assert_eq!(copies.len(), 1, "{os}: only the copy of the good binary, not the broken one: {copies:?}");
        assert_eq!(std::fs::read(a.service_binary()).unwrap(), std::fs::read(&copies[0]).unwrap(), "{os}: the service runs the copy of before");
        assert_eq!(std::fs::read_to_string(a.service_binary()).unwrap(), GOOD_SCRIPT, "{os}");
        // the service restarted for the first install, for the new binary and for the way back
        let restarts = a.log().lines().filter(|l| l.contains("kickstart") || l.contains("restart jarvis-channels.service")).count();
        assert_eq!(restarts, 3, "{os}: {}", a.log());
    }
}

/// A new binary that cannot even start (`staccati` answers 127) must not stop the way back: it has nothing of its own in
/// flight to wait for.
/// @covers LOSSLESS-07
#[test]
fn a_new_binary_that_does_not_start_still_goes_back() {
    let a = Machine::new("back-dead", "Darwin");
    Machine::assert_ok(&a.install_script(GOOD_SCRIPT, &[]));
    let out = a.install_script("#!/nonexistent/interpreter\n", &[("JC_HEALTH_CMD", "false")]);
    assert_eq!(out.status.code(), Some(1), "{}", said(&out));
    assert!(said(&out).contains("rientrato"), "{}", said(&out));
    assert_eq!(std::fs::read_to_string(a.service_binary()).unwrap(), GOOD_SCRIPT);
}

/// Slow WhatsApp is not a broken binary: the process is alive and steady and `health` only complains about the WhatsApp
/// session. The new binary stays, and the slow session is said.
/// @covers LOSSLESS-07
#[test]
fn a_slow_whatsapp_does_not_send_the_service_back() {
    let a = Machine::new("back-slow", "Darwin");
    Machine::assert_ok(&a.install_script(GOOD_SCRIPT, &[]));
    let out = a.install_script(NEW_SCRIPT, &[("JC_HEALTH_CMD", "echo '⚠️ Canali: WhatsApp scollegato'; exit 1")]);
    assert!(!said(&out).contains("rientrato"), "{}", said(&out));
    assert_eq!(std::fs::read_to_string(a.service_binary()).unwrap(), NEW_SCRIPT, "{}", said(&out));
    assert!(said(&out).contains("WhatsApp"), "{}", said(&out));
}

/// Another problem next to WhatsApp is a real failure.
/// @covers LOSSLESS-07
#[test]
fn a_health_problem_besides_whatsapp_goes_back() {
    let a = Machine::new("back-other", "Darwin");
    Machine::assert_ok(&a.install_script(GOOD_SCRIPT, &[]));
    let out = a.install_script(NEW_SCRIPT, &[("JC_HEALTH_CMD", "echo '⚠️ Canali: WhatsApp scollegato; 3 messaggi fermi'; exit 1")]);
    assert_eq!(out.status.code(), Some(1), "{}", said(&out));
    assert_eq!(std::fs::read_to_string(a.service_binary()).unwrap(), GOOD_SCRIPT);
}

/// A warning the new binary already gave before the restart is about the state (a message that arrived without its
/// receipt), not about the binary: the new one stays, and the warning is said. On 02/12 it sent a sound binary back.
/// @covers LOSSLESS-07
#[test]
fn a_warning_that_was_there_before_the_restart_keeps_the_new_binary() {
    let a = Machine::new("back-before", "Darwin");
    Machine::assert_ok(&a.install_script(GOOD_SCRIPT, &[]));
    let warn = "echo '⚠️ Canali: 1 messaggi WhatsApp partiti senza ricevuta di consegna'; exit 1";
    let out = a.install_script(NEW_SCRIPT, &[("JC_HEALTH_BASE_CMD", warn), ("JC_HEALTH_CMD", warn)]);
    Machine::assert_ok(&out);
    assert!(!said(&out).contains("rientrato"), "{}", said(&out));
    assert!(said(&out).contains("c'erano già prima del riavvio") && said(&out).contains("senza ricevuta"), "{}", said(&out));
    assert_eq!(std::fs::read_to_string(a.service_binary()).unwrap(), NEW_SCRIPT);
}

/// A count that moves is the same warning. On 31/12 «1 turni fermi» read «2 turni fermi» after the restart and the sound
/// binary was being sent back, with every new turn held until the old one was in place.
/// @covers LOSSLESS-07
#[test]
fn a_warning_whose_count_moved_keeps_the_new_binary() {
    let a = Machine::new("back-count", "Darwin");
    Machine::assert_ok(&a.install_script(GOOD_SCRIPT, &[]));
    let out = a.install_script(NEW_SCRIPT, &[
        ("JC_HEALTH_BASE_CMD", "echo '⚠️ Canali: 1 turni fermi in coda da oltre mezz'\\''ora; 1 lavori aperti da oltre 3 ore'; exit 1"),
        ("JC_HEALTH_CMD", "echo '⚠️ Canali: 2 turni fermi in coda da oltre mezz'\\''ora; 1 lavori aperti da oltre 3 ore'; exit 1"),
    ]);
    Machine::assert_ok(&out);
    assert!(!said(&out).contains("rientrato"), "{}", said(&out));
    assert_eq!(std::fs::read_to_string(a.service_binary()).unwrap(), NEW_SCRIPT);
}

/// A warning that the restart added still sends the binary back, even next to one that was there before.
/// @covers LOSSLESS-07
#[test]
fn a_warning_added_by_the_restart_still_goes_back() {
    let a = Machine::new("back-added", "Darwin");
    Machine::assert_ok(&a.install_script(GOOD_SCRIPT, &[]));
    let out = a.install_script(NEW_SCRIPT, &[
        ("JC_HEALTH_BASE_CMD", "echo '⚠️ Canali: 1 messaggi WhatsApp partiti senza ricevuta di consegna'; exit 1"),
        ("JC_HEALTH_CMD", "echo '⚠️ Canali: 1 messaggi WhatsApp partiti senza ricevuta di consegna; 3 turni fermi in coda'; exit 1"),
    ]);
    assert_eq!(out.status.code(), Some(1), "{}", said(&out));
    assert!(said(&out).contains("rientrato"), "{}", said(&out));
    assert_eq!(std::fs::read_to_string(a.service_binary()).unwrap(), GOOD_SCRIPT);
}

/// With no copy of before (a machine that never had a binary) there is nothing to go back to: said, exit 1.
/// @covers LOSSLESS-07
#[test]
fn an_unhealthy_first_install_has_no_way_back_and_says_so() {
    let a = Machine::new("back-none", "Darwin");
    let out = a.install_script(NEW_SCRIPT, &[("JC_HEALTH_CMD", "false")]);
    assert_eq!(out.status.code(), Some(1), "{}", said(&out));
    assert!(said(&out).contains("nessuna copia di prima"), "{}", said(&out));
    assert!(!said(&out).contains("rientrato"), "{}", said(&out));
}

// ---- roles: jobs.json migration and the Mac after the handoff ----

fn jobs_json(m: &Machine) -> serde_json::Value {
    serde_json::from_str(&std::fs::read_to_string(m.data().join("jobs.json")).unwrap()).unwrap()
}

fn job<'a>(jobs: &'a serde_json::Value, id: &str) -> &'a serde_json::Value {
    jobs.as_array().unwrap().iter().find(|j| j["id"] == id).unwrap_or_else(|| panic!("no job {id} in {jobs}"))
}

/// The Mac's jobs.json before any migration: no `host` anywhere. `backup-mac` is on the closed list of macOS-only tools.
fn seed_unhosted_jobs(m: &Machine) {
    let every = serde_json::json!({"kind": "every", "minutes": 60});
    let jobs = serde_json::json!([
        {"id": "j-backup", "name": "backup", "paused": false, "schedule": every, "run": {"kind": "command", "argv": ["backup-mac", "run"]}, "deliver": null},
        {"id": "j-portable", "name": "portable", "paused": false, "schedule": every, "run": {"kind": "command", "argv": ["curl", "-s", "https://example.invalid"]}, "deliver": null},
    ]);
    std::fs::write(m.data().join("jobs.json"), serde_json::to_string_pretty(&jobs).unwrap()).unwrap();
}

/// The machine's own service binary: the real one, or a stand-in that does not know the `host-role` subcommand.
fn put_service_binary(m: &Machine, real: bool) {
    let bin = m.data().join("jarvis-channels");
    let _ = std::fs::remove_file(&bin);
    if real {
        std::fs::copy(BIN, &bin).unwrap();
    } else {
        std::fs::write(&bin, "#!/bin/sh\nexit 1\n").unwrap();
    }
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
}

/// A command on the machine, with the folder of the service pinned like the real service has it.
fn run_in_home(m: &Machine, args: &[&str], extra: &[(&str, &str)]) -> Output {
    let data = m.data();
    let mut env: Vec<(&str, &str)> = vec![("JARVIS_CHANNELS_HOME", data.to_str().unwrap())];
    env.extend_from_slice(extra);
    m.run_env(args, &env)
}

/// What the service binary says about the role, with the environment of a service started by launchd or systemd:
/// no JARVIS_HOST_ROLE, so the file decides.
fn binary_host_role(m: &Machine) -> serde_json::Value {
    let out = Command::new(BIN).arg("host-role").env_clear().env("HOME", m.root.join("home")).env("JARVIS_CHANNELS_HOME", m.data()).output().unwrap();
    Machine::assert_ok(&out);
    serde_json::from_slice(&out.stdout).unwrap()
}

fn role_file(m: &Machine) -> serde_json::Value {
    serde_json::from_str(&std::fs::read_to_string(m.data().join("host-role")).unwrap()).unwrap()
}

fn instant(s: &str) -> chrono::DateTime<chrono::Utc> {
    chrono::DateTime::parse_from_rfc3339(s.trim()).unwrap().with_timezone(&chrono::Utc)
}

/// The archive carries jobs.json migrated: the server never gets a Mac job without a host, and takes the main role from
/// the handoff instant of the origin.
#[test]
fn pack_migrates_jobs_and_the_server_never_gets_unhosted_mac_jobs() {
    let mac = Machine::new("mig-mac", "Darwin");
    let server = Machine::new("mig-server", "Linux");
    server.give_secret();
    mac.seed();
    seed_unhosted_jobs(&mac);
    let archive = mac.root.join("state.tar.gz");
    Machine::assert_ok(&mac.run(&["pack", "--stop", archive.to_str().unwrap()]));
    let at = std::fs::read_to_string(mac.data().join("handoff-at")).unwrap();
    Machine::assert_ok(&server.run(&["unpack", archive.to_str().unwrap()]));
    // the stop instant stays in the node's data folder: a job without its own mark of the last round (preventivi-intake)
    // reads the handoff gap from there instead of a fixed window
    assert_eq!(read_trim(&server.data().join("handoff-at")), at.trim(), "handoff-at not placed on the node");

    // every job has a host, and the backup is pinned to the Mac
    let jobs = jobs_json(&server);
    for j in jobs.as_array().unwrap() {
        assert!(matches!(j["host"].as_str(), Some("principale" | "mac")), "job without host: {j}");
    }
    assert_eq!(job(&jobs, "j-backup")["host"], "mac", "{jobs}");
    assert_eq!(job(&jobs, "j-portable")["host"], "principale", "{jobs}");

    // the role file and the binary agree: principale from the handoff instant of the origin
    let file = role_file(&server);
    assert_eq!(file["role"], "principale", "{file}");
    assert_eq!(instant(file["since"].as_str().unwrap()), instant(&at), "{file} vs handoff-at {at}");
    let seen = binary_host_role(&server);
    assert_eq!(seen["role"], "principale", "{seen}");
    assert_eq!(seen["channels"], true, "{seen}");
    assert_eq!(instant(seen["since"].as_str().unwrap()), instant(&at), "{seen}");
}

/// A migration that is missing, fails, or leaves a job without host stops the handoff: no archive is written.
#[test]
fn pack_writes_no_archive_when_the_migration_is_missing_or_fails_or_leaves_a_job_unhosted() {
    let noop = "import shutil, sys\nshutil.copy(sys.argv[1], sys.argv[sys.argv.index('--out') + 1])\n"; // "migrates" without assigning hosts
    let fails = "import sys\nsys.exit(3)\n";
    for (case, script) in [("missing", None), ("failing", Some(fails)), ("no-op", Some(noop))] {
        let m = Machine::new(&format!("migfail-{case}"), "Darwin");
        m.seed();
        seed_unhosted_jobs(&m);
        let path = match script {
            Some(body) => {
                let p = m.root.join("migrate.py");
                std::fs::write(&p, body).unwrap();
                p
            }
            None => m.root.join("does-not-exist.py"),
        };
        let archive = m.root.join("state.tar.gz");
        let out = m.run_env(&["pack", "--stop", archive.to_str().unwrap()], &[("JC_MIGRATE", path.to_str().unwrap())]);
        assert!(!out.status.success(), "{case}: pack must fail: {}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        assert!(!archive.exists(), "{case}: no archive after a failed migration");
        // the live jobs.json is never touched by the migration
        assert!(!std::fs::read_to_string(m.data().join("jobs.json")).unwrap().contains("\"host\""), "{case}");
    }
}

/// After the handoff the Mac refuses to start with a binary that does not know roles, and with the new binary it runs
/// only the scheduler of its own jobs.
#[test]
fn mac_role_refuses_an_old_binary_and_then_runs_only_the_scheduler() {
    let mac = Machine::new("macrole", "Darwin");
    mac.seed();
    seed_unhosted_jobs(&mac);
    put_service_binary(&mac, true);
    Machine::assert_ok(&mac.run(&["role", "tutti"])); // the single-machine role before the move: epoch 1
    let before = std::fs::read_to_string(mac.data().join("host-role")).unwrap();
    let jobs_before = std::fs::read(mac.data().join("jobs.json")).unwrap();
    let archive = mac.root.join("state.tar.gz");
    Machine::assert_ok(&run_in_home(&mac, &["pack", "--stop", archive.to_str().unwrap()], &[]));
    let at = std::fs::read_to_string(mac.data().join("handoff-at")).unwrap();
    let log_after_pack = mac.log();

    // an old binary: refused, nothing changes and the service is not started
    put_service_binary(&mac, false);
    let out = run_in_home(&mac, &["mac-role"], &[]);
    assert_eq!(out.status.code(), Some(1), "{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    assert!(String::from_utf8_lossy(&out.stderr).contains("non conosce i ruoli"), "{}", String::from_utf8_lossy(&out.stderr));
    assert_eq!(std::fs::read_to_string(mac.data().join("host-role")).unwrap(), before, "the role file must not change");
    assert_eq!(std::fs::read(mac.data().join("jobs.json")).unwrap(), jobs_before);
    assert!(!mac.data().join("jobs.json.prima-ruoli").exists());
    assert!(mac.data().join("handoff-out").exists(), "the machine stays marked as handed over");
    assert_eq!(mac.log(), log_after_pack, "the service is not touched by a refused mac-role");

    // the new binary: role mac from the handoff instant, jobs migrated, handoff-out gone, service started
    put_service_binary(&mac, true);
    let out = run_in_home(&mac, &["mac-role"], &[("JC_RELAY_CMD", RELAY)]);
    Machine::assert_ok(&out);
    let file = role_file(&mac);
    assert_eq!(file["role"], "mac", "{file}");
    assert_eq!(file["before"], "principale", "{file}");
    assert_eq!(instant(file["since"].as_str().unwrap()), instant(&at), "{file}");
    assert_eq!(file["epoch"], 2, "epoch of the handover = previous + 1: {file}");
    assert!(mac.data().join("handoff-out").exists(), "handoff-out stays for good on the machine that handed over");
    assert_eq!(std::fs::read(mac.data().join("jobs.json.prima-ruoli")).unwrap(), jobs_before, "the unmigrated copy is kept");
    let jobs = jobs_json(&mac);
    assert_eq!(job(&jobs, "j-backup")["host"], "mac", "{jobs}");
    assert_eq!(job(&jobs, "j-portable")["host"], "principale", "{jobs}");
    assert!(mac.log().contains("kickstart"), "the service starts again: {}", mac.log());
    // what the started service reads: the Mac role, with no channel (two WhatsApp devices never meet)
    let seen = binary_host_role(&mac);
    assert_eq!(seen["role"], "mac", "{seen}");
    assert_eq!(seen["channels"], false, "{seen}");
    // a second run is harmless: still mac, still no channel (the relay now comes from the plist it wrote)
    Machine::assert_ok(&run_in_home(&mac, &["mac-role"], &[]));
    assert_eq!(role_file(&mac)["role"], "mac");
    assert_eq!(binary_host_role(&mac)["channels"], false);
}

/// The order matters: `mac-role` before `pack --stop` (or after a hot pack, which does not stop anything) is refused
/// and changes nothing.
#[test]
fn mac_role_is_refused_before_the_handoff() {
    let mac = Machine::new("macrole-early", "Darwin");
    mac.seed();
    seed_unhosted_jobs(&mac);
    put_service_binary(&mac, true);
    let jobs_before = std::fs::read(mac.data().join("jobs.json")).unwrap();
    let check = |when: &str| {
        let out = run_in_home(&mac, &["mac-role"], &[]);
        assert_eq!(out.status.code(), Some(1), "{when}: {}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        assert!(String::from_utf8_lossy(&out.stderr).contains("handoff-out"), "{when}: {}", String::from_utf8_lossy(&out.stderr));
        assert!(!mac.data().join("host-role").exists(), "{when}: no role written");
        assert_eq!(std::fs::read(mac.data().join("jobs.json")).unwrap(), jobs_before, "{when}");
        assert!(mac.log().is_empty(), "{when}: the service is not touched: {}", mac.log());
    };
    check("before any pack");
    let hot = mac.root.join("hot.tar.gz");
    Machine::assert_ok(&run_in_home(&mac, &["pack", hot.to_str().unwrap()], &[]));
    check("after a hot pack");
}

// ---- the machine that handed over: no remedy reopens its channels; the Mac keeps its variables and gets a relay ----

/// A binary from before roles still in service: nothing in flight (`staccati` exits 0), it detaches its rounds, and it
/// does not know the `host-role` subcommand.
fn put_old_service_binary(m: &Machine) {
    let bin = m.data().join("jarvis-channels");
    let _ = std::fs::remove_file(&bin);
    std::fs::write(&bin, "#!/bin/sh\n# detach-run\n[ \"$1\" = host-role ] && exit 2\nexit 0\n").unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
}

fn service_started(os: &str, log: &str) -> bool {
    if os == "Darwin" {
        log.contains("kickstart")
    } else {
        log.contains("restart jarvis-channels.service")
    }
}

fn read_trim(p: &Path) -> String {
    std::fs::read_to_string(p).unwrap_or_else(|e| panic!("{}: {e}", p.display())).trim().to_string()
}

fn stderr(o: &Output) -> String {
    String::from_utf8_lossy(&o.stderr).into_owned()
}

/// The whole sequence: old binary in service, `pack --stop`, `mac-role` refused, its remedy followed (install, even
/// with the old override JC_RIPRENDI in the environment): the binary is new, handoff-out is still there, the role
/// opens no channel and no service was started. Then `mac-role` succeeds and the machine is `mac`.
#[test]
fn following_the_remedy_never_reopens_the_channels_on_a_machine_that_handed_over() {
    for os in ["Darwin", "Linux"] {
        let m = Machine::new(&format!("remedy-{os}"), os);
        m.seed();
        seed_unhosted_jobs(&m);
        put_old_service_binary(&m);
        // the Mac writes `tutti` first (the documented order); the Linux one is a legacy folder with no role at all
        if os == "Darwin" {
            Machine::assert_ok(&run_in_home(&m, &["role", "tutti"], &[]));
        }
        let role_before = std::fs::read_to_string(m.data().join("host-role")).ok();
        let archive = m.root.join("state.tar.gz");
        Machine::assert_ok(&run_in_home(&m, &["pack", "--stop", archive.to_str().unwrap()], &[]));

        // the floor is the handover epoch: an old role put back (Darwin: `tutti` epoch 1) no longer opens anything
        let epoch = read_trim(&m.data().join("handoff-epoch"));
        assert_eq!(read_trim(&m.data().join("host-role-floor")), epoch, "{os}: floor = handoff-epoch");
        assert_eq!(binary_host_role(&m)["channels"], false, "{os}: closed after pack --stop");
        let below = (epoch.parse::<u64>().unwrap() - 1).to_string();
        let low = run_in_home(&m, &["role", "mac", "--epoch", &below], &[]);
        assert_eq!(low.status.code(), Some(1), "{os}: an epoch below the floor is refused: {}", stderr(&low));
        assert!(stderr(&low).contains("sotto il minimo"), "{os}: {}", stderr(&low));
        // nor can a role with channels be written by hand
        let by_hand = run_in_home(&m, &["role", "tutti"], &[]);
        assert_eq!(by_hand.status.code(), Some(1), "{os}: {}", stderr(&by_hand));
        assert!(stderr(&by_hand).contains("passaggio inverso"), "{os}: {}", stderr(&by_hand));

        // mac-role with the old binary: refused, and its remedy names no override that would restart the service
        let out = run_in_home(&m, &["mac-role"], &[]);
        assert_eq!(out.status.code(), Some(1), "{os}: {}", stderr(&out));
        assert!(stderr(&out).contains("non conosce i ruoli"), "{os}: {}", stderr(&out));
        assert!(!stderr(&out).contains("JC_RIPRENDI"), "{os}: the remedy must not restart anything: {}", stderr(&out));
        assert!(stderr(&out).contains("passaggio inverso"), "{os}: the way back is named: {}", stderr(&out));
        // going back to a binary that does not know roles is refused as well
        let old = m.root.join("old-binary");
        std::fs::copy(m.data().join("jarvis-channels"), &old).unwrap();
        let back = run_in_home(&m, &["indietro", old.to_str().unwrap()], &[]);
        assert_eq!(back.status.code(), Some(1), "{os}: {}", stderr(&back));
        assert!(stderr(&back).contains("non conosce i ruoli"), "{os}: {}", stderr(&back));

        // the remedy: install the new binary, with the old override still in the environment
        let log_before = m.log();
        let new = m.root.join("repo/target/release/jarvis-channels");
        let out = run_in_home(&m, &["install"], &[("JC_NEW", new.to_str().unwrap()), ("JC_RIPRENDI", "1")]);
        Machine::assert_ok(&out);
        assert!(m.data().join("handoff-out").exists(), "{os}: install keeps handoff-out");
        assert_eq!(std::fs::read_to_string(m.data().join("host-role")).ok(), role_before, "{os}: install writes no role");
        assert_eq!(binary_host_role(&m)["channels"], false, "{os}: still no channel");
        assert_eq!(m.log(), log_before, "{os}: install started no service on a machine that handed over");
        assert!(stderr(&out).contains("mac-role"), "{os}: it names the next step: {}", stderr(&out));
        let knows = Command::new(m.data().join("jarvis-channels")).arg("host-role").env("JARVIS_CHANNELS_HOME", m.data()).output().unwrap();
        assert!(knows.status.success(), "{os}: the binary in service is the new one");

        // now mac-role succeeds: role mac, no channel, handoff-out kept, service started with the scheduler only
        let relay = r#"["ssh","main-node","jarvis-channels","send-to"]"#;
        Machine::assert_ok(&run_in_home(&m, &["mac-role"], &[("JC_RELAY_CMD", relay)]));
        assert_eq!(role_file(&m)["role"], "mac", "{os}");
        let seen = binary_host_role(&m);
        assert_eq!((seen["role"].as_str(), seen["channels"].as_bool()), (Some("mac"), Some(false)), "{os}: {seen}");
        assert!(m.data().join("handoff-out").exists(), "{os}");
        assert!(service_started(os, &m.log()), "{os}: {}", m.log());
        if os == "Linux" {
            let env = std::fs::read_to_string(m.data().join("service.env")).unwrap();
            assert!(env.contains(&format!("JARVIS_RELAY_CMD='{relay}'\n")), "{env}");
            assert!(env.contains("JARVIS_QUADRA_URL=https://example.invalid"), "{env}");
        }

        // once the machine is mac, install restarts its service again (scheduler only)
        let mid = m.log().len();
        Machine::assert_ok(&run_in_home(&m, &["install"], &[("JC_NEW", new.to_str().unwrap())]));
        assert!(service_started(os, &m.log()[mid..]), "{os}: {}", m.log());
        assert_eq!(binary_host_role(&m)["channels"], false, "{os}");
        assert!(m.data().join("handoff-out").exists(), "{os}");
    }
}

/// The launchd plist of a Mac before the handoff: addresses only (never secrets), plus the variables the script must
/// rebuild or drop.
fn put_fixture_plist(m: &Machine, relay: Option<&str>) -> PathBuf {
    let agents = m.root.join("home/Library/LaunchAgents");
    std::fs::create_dir_all(&agents).unwrap();
    let mut vars = String::from(
        "<key>PATH</key><string>/old/path</string>\n<key>JARVIS_CHANNELS_HOME</key><string>/old/home</string>\n<key>HOME</key><string>/old</string>\n\
         <key>ANTHROPIC_BASE_URL</key><string>http://127.0.0.1:9/fake-proxy</string>\n\
         <key>JARVIS_QUADRA_URL</key><string>https://quadra.invalid/api?a=1&amp;b=2</string>\n\
         <key>JARVIS_HOST_ROLE</key><string>tutti</string>\n",
    );
    if let Some(r) = relay {
        vars.push_str(&format!("<key>JARVIS_RELAY_CMD</key><string>{r}</string>\n"));
    }
    let plist = agents.join("com.jarvis.channels.plist");
    std::fs::write(&plist, format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<plist version=\"1.0\">\n<dict>\n<key>EnvironmentVariables</key>\n<dict>\n{vars}</dict>\n<key>Label</key><string>com.jarvis.channels</string>\n</dict>\n</plist>\n")).unwrap();
    plist
}

fn plist_env(p: &Path) -> serde_json::Value {
    let out = Command::new("python3").arg("-c").arg("import plistlib,json,sys; print(json.dumps(plistlib.load(open(sys.argv[1],'rb'))['EnvironmentVariables']))").arg(p).output().unwrap();
    Machine::assert_ok(&out);
    serde_json::from_slice(&out.stdout).unwrap()
}

/// A Mac ready for the handoff: real binary, role tutti, variables only in its plist (a Mac never had service.env).
fn mac_with_plist(tag: &str, relay: Option<&str>) -> (Machine, PathBuf) {
    let mac = Machine::new(tag, "Darwin");
    mac.seed();
    std::fs::remove_file(mac.data().join("service.env")).unwrap();
    seed_unhosted_jobs(&mac);
    put_service_binary(&mac, true);
    let plist = put_fixture_plist(&mac, relay);
    Machine::assert_ok(&run_in_home(&mac, &["role", "tutti"], &[]));
    (mac, plist)
}

/// `pack --stop` moves the plist aside and still reads it: the archive carries the addresses but neither the relay
/// (the server would forward to itself) nor a role override. `mac-role` rebuilds the plist with the same addresses
/// (XML-escaped) and the relay; an invalid relay changes nothing.
#[test]
fn the_mac_keeps_its_service_variables_and_gets_a_relay_after_the_handoff() {
    let (mac, plist) = mac_with_plist("plist-vars", Some(r#"["ssh","old-node","jarvis-channels","send-to"]"#));
    let archive = mac.root.join("state.tar.gz");
    Machine::assert_ok(&run_in_home(&mac, &["pack", "--stop", archive.to_str().unwrap()], &[]));
    assert!(!plist.exists() && plist.with_extension("plist.disabled").exists(), "pack --stop moved the plist aside");
    let out = Command::new("tar").arg("-xzOf").arg(&archive).arg("jarvis-channels/service.env").output().unwrap();
    assert!(out.status.success(), "the archive has a service.env: {}", stderr(&out));
    let env = String::from_utf8_lossy(&out.stdout);
    assert!(env.contains("ANTHROPIC_BASE_URL=http://127.0.0.1:9/fake-proxy\n"), "{env}");
    assert!(env.contains("JARVIS_QUADRA_URL=https://quadra.invalid/api?a=1&b=2\n"), "{env}");
    assert!(!env.contains("JARVIS_RELAY_CMD"), "the relay never travels: {env}");
    assert!(!env.contains("JARVIS_HOST_ROLE") && !env.contains("PATH="), "{env}");

    // an invalid relay: refused before anything changes
    let role_before = std::fs::read_to_string(mac.data().join("host-role")).unwrap();
    for bad in ["not json", "[]", r#"["ssh",""]"#, r#"{"a":1}"#] {
        let out = run_in_home(&mac, &["mac-role"], &[("JC_RELAY_CMD", bad)]);
        assert_eq!(out.status.code(), Some(1), "{bad}: {}", stderr(&out));
        assert!(stderr(&out).contains("JARVIS_RELAY_CMD"), "{bad}: {}", stderr(&out));
        assert_eq!(std::fs::read_to_string(mac.data().join("host-role")).unwrap(), role_before, "{bad}");
        assert!(!plist.exists(), "{bad}: no plist written");
    }

    // the relay given to mac-role wins over the one of the old plist
    let relay = r#"["ssh","main-node","jarvis-channels","send-to"]"#;
    Machine::assert_ok(&run_in_home(&mac, &["mac-role"], &[("JC_RELAY_CMD", relay)]));
    let env = plist_env(&plist);
    assert_eq!(env["ANTHROPIC_BASE_URL"], "http://127.0.0.1:9/fake-proxy", "{env}");
    assert_eq!(env["JARVIS_QUADRA_URL"], "https://quadra.invalid/api?a=1&b=2", "{env}");
    assert_eq!(env["JARVIS_RELAY_CMD"], relay, "{env}");
    assert!(env.get("JARVIS_HOST_ROLE").is_none(), "a role override never survives: {env}");
    assert_eq!(env["JARVIS_CHANNELS_HOME"], mac.data().to_str().unwrap(), "{env}");
    assert!(env["PATH"].as_str().unwrap().starts_with(mac.data().to_str().unwrap()), "{env}");
    assert!(std::fs::read_to_string(&plist).unwrap().contains("a=1&amp;b=2"), "values are XML-escaped");
    // run again without JC_RELAY_CMD: the relay of the live plist stays
    Machine::assert_ok(&run_in_home(&mac, &["mac-role"], &[]));
    assert_eq!(plist_env(&plist)["JARVIS_RELAY_CMD"], relay);
}

/// Without JC_RELAY_CMD the relay comes from the plist of before; with none anywhere mac-role refuses, unless
/// JC_RELAY_NONE says on purpose that the Mac's messages stay queued.
#[test]
fn the_mac_relay_comes_from_the_old_plist_or_its_absence_is_said() {
    let old = r#"["ssh","old-node","jarvis-channels","send-to"]"#;
    let (mac, plist) = mac_with_plist("relay-old", Some(old));
    Machine::assert_ok(&run_in_home(&mac, &["pack", "--stop", mac.root.join("state.tar.gz").to_str().unwrap()], &[]));
    Machine::assert_ok(&run_in_home(&mac, &["mac-role"], &[]));
    assert_eq!(plist_env(&plist)["JARVIS_RELAY_CMD"], old);

    let (mac, plist) = mac_with_plist("relay-none", None);
    Machine::assert_ok(&run_in_home(&mac, &["pack", "--stop", mac.root.join("state.tar.gz").to_str().unwrap()], &[]));
    // with no relay anywhere mac-role refuses and changes nothing: the Mac's job messages would stay queued
    let (log_before, role_before) = (mac.log(), std::fs::read_to_string(mac.data().join("host-role")).ok());
    let out = run_in_home(&mac, &["mac-role"], &[]);
    assert!(!out.status.success(), "mac-role without a relay must fail");
    assert!(stderr(&out).contains("JARVIS_RELAY_CMD non impostata") && stderr(&out).contains(".local/bin/jarvis-channels"), "{}", stderr(&out));
    assert_eq!(std::fs::read_to_string(mac.data().join("host-role")).ok(), role_before, "role unchanged by the refusal");
    assert_eq!(mac.log(), log_before, "service untouched by the refusal");
    // said on purpose, it runs and keeps the messages queued
    let out = run_in_home(&mac, &["mac-role"], &[("JC_RELAY_NONE", "test without a main node")]);
    Machine::assert_ok(&out);
    assert!(stderr(&out).contains("JARVIS_RELAY_CMD non impostata"), "{}", stderr(&out));
    let env = plist_env(&plist);
    assert!(env.get("JARVIS_RELAY_CMD").is_none(), "{env}");
    assert_eq!(env["ANTHROPIC_BASE_URL"], "http://127.0.0.1:9/fake-proxy", "{env}");
    assert!(mac.log().contains("kickstart"), "{}", mac.log());
}

/// The way back to OpenClaw opens WhatsApp too: on a Mac that handed its state over it is refused and touches nothing.
#[test]
fn rollback_to_openclaw_is_refused_on_a_machine_that_handed_over() {
    let mac = Machine::new("rollback", "Darwin");
    mac.seed();
    Machine::assert_ok(&run_in_home(&mac, &["pack", "--stop", mac.root.join("state.tar.gz").to_str().unwrap()], &[]));
    let before = mac.log();
    let out = run_in_home(&mac, &["rollback"], &[]);
    assert!(!out.status.success(), "rollback after the handoff must fail");
    assert!(stderr(&out).contains("handoff-out"), "{}", stderr(&out));
    assert_eq!(mac.log(), before, "nothing bootstrapped or killed: {}", mac.log());
}

// ---- one road on Linux (the user unit), secrets and store checked before extracting, the way back ----

/// A cold archive of `a` (its service stopped and proven idle): what a node opens without an override.
fn cold_archive(a: &Machine) -> PathBuf {
    let archive = a.root.join("state.tar.gz");
    Machine::assert_ok(&a.run(&["pack", "--stop", archive.to_str().unwrap()]));
    archive
}

/// A SYSTEM unit of the same name that is not masked, or is running, is refused by unpack and by install before anything
/// is touched: it would open WhatsApp a second time on the same account. Masked, not-found or absent do not stop it, and
/// on macOS the probe does not exist.
#[test]
fn unpack_and_install_refuse_while_a_system_unit_of_the_same_name_is_not_masked() {
    let a = Machine::new("sysunit-a", "Linux");
    a.seed();
    let archive = cold_archive(&a);
    for (enabled, active) in [("disabled", ""), ("enabled", ""), ("static", ""), ("masked", "active"), ("", "active")] {
        let b = Machine::new(&format!("sysunit-b-{enabled}-{active}"), "Linux");
        b.give_secret();
        let env = [("FAKE_SYSTEM_ENABLED", enabled), ("FAKE_SYSTEM_ACTIVE", active)];
        let out = b.run_env(&["unpack", archive.to_str().unwrap()], &env);
        assert_eq!(out.status.code(), Some(1), "{enabled}/{active}: {}", said(&out));
        assert!(stderr(&out).contains("jarvis-channels.service") && stderr(&out).contains("systemctl mask"), "{enabled}/{active}: {}", stderr(&out));
        assert!(!b.data().join("channels.sqlite").exists() && !b.data().join("config.json").exists(), "{enabled}/{active}: nothing extracted");
        assert!(b.log().is_empty(), "{enabled}/{active}: no service touched: {}", b.log());
        let new = b.root.join("repo/target/release/jarvis-channels");
        let inst = b.run_env(&["install"], &[("JC_NEW", new.to_str().unwrap()), env[0], env[1]]);
        assert_eq!(inst.status.code(), Some(1), "{enabled}/{active}: install: {}", said(&inst));
        assert!(stderr(&inst).contains("systemctl mask"), "{enabled}/{active}: {}", stderr(&inst));
        assert!(!b.service_binary().exists() && b.log().is_empty(), "{enabled}/{active}: install changed nothing: {}", b.log());
    }
    // not a unit of ours: masked, masked-runtime, not-found or nothing at all, and not running
    for enabled in ["masked", "masked-runtime", "not-found", ""] {
        let b = Machine::new(&format!("sysunit-ok-{enabled}"), "Linux");
        b.give_secret();
        Machine::assert_ok(&b.run_env(&["unpack", archive.to_str().unwrap()], &[("FAKE_SYSTEM_ENABLED", enabled)]));
        assert!(b.log().contains("restart jarvis-channels.service"), "{enabled}: {}", b.log());
    }
    // macOS has no system unit: the probe is not run there
    let m = Machine::new("sysunit-mac", "Darwin");
    m.give_secret();
    Machine::assert_ok(&m.run_env(&["unpack", archive.to_str().unwrap()], &[("FAKE_SYSTEM_ENABLED", "enabled"), ("FAKE_SYSTEM_ACTIVE", "active")]));
}

/// A `keychain:` reference of the archive's config.json with no secret here: refused before extracting (exit 1, nothing
/// changed). Placed first and started after, the service panics at its first start.
#[test]
fn unpack_refuses_before_extracting_when_a_channel_secret_is_missing() {
    let a = Machine::new("nosecret-a", "Linux");
    a.seed();
    let archive = cold_archive(&a);
    for os in ["Linux", "Darwin"] {
        let b = Machine::new(&format!("nosecret-b-{os}"), os);
        let out = b.run(&["unpack", archive.to_str().unwrap()]);
        assert_eq!(out.status.code(), Some(1), "{os}: {}", said(&out));
        assert!(said(&out).contains("manca il segreto: svc / acc") && stderr(&out).contains("niente cambiato"), "{os}: {}", said(&out));
        assert!(!b.data().join("channels.sqlite").exists() && !b.data().join("config.json").exists(), "{os}: nothing extracted");
        assert!(b.log().is_empty(), "{os}: no service touched: {}", b.log());
        b.give_secret();
        Machine::assert_ok(&b.run(&["unpack", archive.to_str().unwrap()]));
    }
}

/// config.json of another system names its own whatsapp.db: the channel would not start. unpack points a store outside the
/// data folder at this folder's whatsapp.db (0600) and leaves one already inside alone, byte for byte.
#[test]
fn unpack_points_the_whatsapp_store_at_its_own_folder() {
    let a = Machine::new("store-a", "Darwin");
    a.seed();
    let config = |store: &Path| serde_json::json!({"token": "keychain:svc/acc", "channels": {"whatsapp": {"store": store, "number": "+390000000"}}});
    std::fs::write(a.data().join("config.json"), config(&a.data().join("whatsapp.db")).to_string()).unwrap();
    let archive = a.root.join("state.tar.gz");
    Machine::assert_ok(&a.run(&["pack", archive.to_str().unwrap()]));
    let b = Machine::new("store-b", "Linux");
    b.give_secret();
    Machine::assert_ok(&b.run_env(&["unpack", archive.to_str().unwrap()], &[("JC_ALLOW_HOT_ARCHIVE", "1")]));
    let got: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(b.data().join("config.json")).unwrap()).unwrap();
    assert_eq!(got["channels"]["whatsapp"]["store"], b.data().join("whatsapp.db").to_str().unwrap(), "{got}");
    assert_eq!(got["channels"]["whatsapp"]["number"], "+390000000", "the rest of the config stays: {got}");
    assert_eq!(got["token"], "keychain:svc/acc", "{got}");
    let mode = std::fs::metadata(b.data().join("config.json")).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "config.json private");

    // a store already inside this folder: the file is not rewritten
    let c = Machine::new("store-c", "Linux");
    c.give_secret();
    let inside = config(&c.data().join("whatsapp.db")).to_string();
    std::fs::write(a.data().join("config.json"), &inside).unwrap();
    Machine::assert_ok(&a.run(&["pack", archive.to_str().unwrap()]));
    Machine::assert_ok(&c.run_env(&["unpack", archive.to_str().unwrap()], &[("JC_ALLOW_HOT_ARCHIVE", "1")]));
    assert_eq!(std::fs::read_to_string(c.data().join("config.json")).unwrap(), inside);
}

/// JC_NO_SERVICE leaves the service off (state in place, nothing started) and JC_TOPICS_URL writes engine.json's "topics"
/// before the service starts; both empty = as before.
#[test]
fn unpack_can_leave_the_service_off_and_point_engine_json_at_this_machines_topics() {
    let a = Machine::new("topics-a", "Darwin");
    a.seed();
    let engine = r#"{"topics":"https://127.0.0.1:3333","model":"m"}"#;
    std::fs::write(a.data().join("engine.json"), engine).unwrap();
    let archive = a.root.join("state.tar.gz");
    Machine::assert_ok(&a.run(&["pack", archive.to_str().unwrap()]));
    let hot = [("JC_ALLOW_HOT_ARCHIVE", "1")];
    let url = "http://127.0.0.1:3333";
    let engine_of = |m: &Machine| -> serde_json::Value { serde_json::from_str(&std::fs::read_to_string(m.data().join("engine.json")).unwrap()).unwrap() };

    // no service, other address: the state is in, nothing started, no unit written
    let b = Machine::new("topics-b", "Linux");
    b.give_secret();
    Machine::assert_ok(&b.run_env(&["unpack", archive.to_str().unwrap()], &[hot[0], ("JC_NO_SERVICE", "1"), ("JC_TOPICS_URL", url)]));
    assert!(b.log().is_empty(), "nothing started: {}", b.log());
    assert!(!b.root.join("home/.config/systemd/user/jarvis-channels.service").exists(), "no unit written");
    assert!(b.data().join("channels.sqlite").exists());
    let e = engine_of(&b);
    assert_eq!((e["topics"].as_str(), e["model"].as_str()), (Some(url), Some("m")), "{e}");
    assert_eq!(std::fs::metadata(b.data().join("engine.json")).unwrap().permissions().mode() & 0o777, 0o600);

    // with the service: the address is written before it starts
    let c = Machine::new("topics-c", "Linux");
    c.give_secret();
    Machine::assert_ok(&c.run_env(&["unpack", archive.to_str().unwrap()], &[hot[0], ("JC_TOPICS_URL", url)]));
    assert!(c.log().contains("restart jarvis-channels.service"), "{}", c.log());
    assert_eq!(engine_of(&c)["topics"], url);

    // neither set: engine.json as it came
    let d = Machine::new("topics-d", "Linux");
    d.give_secret();
    Machine::assert_ok(&d.run_env(&["unpack", archive.to_str().unwrap()], &hot));
    assert_eq!(std::fs::read_to_string(d.data().join("engine.json")).unwrap(), engine);
    assert!(d.log().contains("restart jarvis-channels.service"), "{}", d.log());
}

/// The Mac that handed over, running again as `mac` (scheduler only, the way mac-role leaves it), and a node that took its
/// state, grew it and packed it again: `(mac, node, archive back)`. The node has a row in whatsapp.db the Mac lacks.
fn way_back(mac_os: &'static str, node_os: &'static str, tag: &str) -> (Machine, Machine, PathBuf) {
    let mac = Machine::new(&format!("wb-mac-{tag}"), mac_os);
    mac.seed();
    seed_unhosted_jobs(&mac);
    mac.give_secret();
    if mac_os == "Darwin" {
        std::fs::remove_file(mac.data().join("service.env")).unwrap();
        put_fixture_plist(&mac, None);
    }
    put_service_binary(&mac, true);
    Machine::assert_ok(&run_in_home(&mac, &["role", "tutti"], &[]));
    let go = mac.root.join("go.tar.gz");
    Machine::assert_ok(&run_in_home(&mac, &["pack", "--stop", go.to_str().unwrap()], &[]));
    let node = Machine::new(&format!("wb-node-{tag}"), node_os);
    node.give_secret();
    Machine::assert_ok(&run_in_home(&node, &["unpack", go.to_str().unwrap()], &[]));
    // the Mac runs its own jobs, no channel, forwarding to the node
    Machine::assert_ok(&run_in_home(&mac, &["mac-role"], &[("JC_RELAY_CMD", RELAY)]));
    // the node ran: its WhatsApp session moved on
    for (db, row) in [("whatsapp.db", "insert into device(v) values ('dal nodo')"), ("channels.sqlite", "insert into outbox(v) values ('dal nodo')")] {
        assert!(Command::new("sqlite3").arg(node.data().join(db)).arg(row).status().unwrap().success());
    }
    let back = node.root.join("ritorno.tar.gz");
    Machine::assert_ok(&run_in_home(&node, &["pack", "--stop", back.to_str().unwrap()], &[]));
    (mac, node, back)
}

fn prima_dirs(m: &Machine) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(m.data()).unwrap().flatten().map(|e| e.path()).filter(|p| p.file_name().unwrap().to_string_lossy().starts_with("prima-")).collect();
    v.sort();
    v
}

/// The way back: the Mac that handed over takes the node's state while its own `mac` service still runs. It stops that
/// service first (and proves it), moves what it had into prima-<epoch>/, writes `tutti` with a higher epoch, and starts
/// the service again without the relay of its `mac` days.
#[test]
fn the_way_back_stops_the_origin_service_first_and_keeps_the_older_files() {
    for (mac_os, node_os) in [("Darwin", "Linux"), ("Linux", "Darwin")] {
        let (mac, node, back) = way_back(mac_os, node_os, mac_os);
        let (old_wa, old_role, old_jobs) = (dump(&mac.data().join("whatsapp.db")), role_file(&mac), std::fs::read(mac.data().join("jobs.json")).unwrap());
        assert_eq!(old_role["role"], "mac", "{mac_os}: the origin runs as mac before the way back");
        assert!(!old_wa.contains("dal nodo"));
        let log_len = mac.log().len();
        let out = run_in_home(&mac, &["unpack", back.to_str().unwrap()], &[("JC_UNPACK_OVER", "ritorno dal nodo (prova)")]);
        Machine::assert_ok(&out);
        // stopped first, started after: both in the service log, in that order
        let after = mac.log()[log_len..].to_string();
        let stop = after.find(if mac_os == "Darwin" { "bootout" } else { "disable --now" }).unwrap_or_else(|| panic!("{mac_os}: the service was never stopped: {after}"));
        let start = after.rfind(if mac_os == "Darwin" { "kickstart" } else { "restart jarvis-channels.service" }).unwrap_or_else(|| panic!("{mac_os}: not started again: {after}"));
        assert!(stop < start, "{mac_os}: {after}");
        // the node's state is the Mac's now
        assert_eq!(dump(&mac.data().join("whatsapp.db")), dump(&node.data().join("whatsapp.db")), "{mac_os}");
        assert!(dump(&mac.data().join("whatsapp.db")).contains("dal nodo"), "{mac_os}");
        assert_eq!(dump(&mac.data().join("channels.sqlite")), dump(&node.data().join("channels.sqlite")), "{mac_os}");
        assert_eq!(std::fs::read(mac.data().join("jobs.json")).unwrap(), std::fs::read(node.data().join("jobs.json")).unwrap(), "{mac_os}");
        // what the Mac had stays, in one prima-<epoch>/ folder
        let prima = prima_dirs(&mac);
        assert_eq!(prima.len(), 1, "{mac_os}: {prima:?}");
        assert_eq!(dump(&prima[0].join("whatsapp.db")), old_wa, "{mac_os}");
        assert_eq!(std::fs::read(prima[0].join("jobs.json")).unwrap(), old_jobs, "{mac_os}");
        assert_eq!(serde_json::from_str::<serde_json::Value>(&std::fs::read_to_string(prima[0].join("host-role")).unwrap()).unwrap(), old_role, "{mac_os}");
        // role tutti, epoch above everything, no handoff mark: the channels open here again
        let role = role_file(&mac);
        assert_eq!(role["role"], "tutti", "{mac_os}: {role}");
        assert!(role["epoch"].as_u64().unwrap() > old_role["epoch"].as_u64().unwrap(), "{mac_os}: {role} vs {old_role}");
        assert!(role["epoch"].as_u64().unwrap() > read_trim(&node.data().join("handoff-epoch")).parse::<u64>().unwrap() - 1, "{mac_os}: {role}");
        assert!(!mac.data().join("handoff-out").exists(), "{mac_os}");
        let seen = binary_host_role(&mac);
        assert_eq!((seen["role"].as_str(), seen["channels"].as_bool()), (Some("tutti"), Some(true)), "{mac_os}: {seen}");
        // the relay of the `mac` days does not come back: the channels are here, forwarding would loop to the stopped node
        if mac_os == "Darwin" {
            let env = plist_env(&mac.root.join("home/Library/LaunchAgents/com.jarvis.channels.plist"));
            assert!(env.get("JARVIS_RELAY_CMD").is_none(), "{env}");
            assert_eq!(env["ANTHROPIC_BASE_URL"], "http://127.0.0.1:9/fake-proxy", "the addresses stay: {env}");
        } else {
            let env = std::fs::read_to_string(mac.data().join("service.env")).unwrap_or_default();
            assert!(!env.contains("JARVIS_RELAY_CMD"), "{env}");
        }
    }
}

/// A way back that cannot prove the origin stopped changes nothing: the service still has a pid, or an instance holds the
/// folder. Without the reason, or without handoff-out, no state is overwritten.
#[test]
fn the_way_back_changes_nothing_when_the_origin_cannot_be_proven_stopped_or_has_no_reason() {
    let (mac, _node, back) = way_back("Darwin", "Linux", "refuse");
    let (wa, role) = (dump(&mac.data().join("whatsapp.db")), std::fs::read_to_string(mac.data().join("host-role")).unwrap());
    let unchanged = |what: &str| {
        assert_eq!(dump(&mac.data().join("whatsapp.db")), wa, "{what}");
        assert_eq!(std::fs::read_to_string(mac.data().join("host-role")).unwrap(), role, "{what}");
        assert!(prima_dirs(&mac).is_empty() && mac.data().join("handoff-out").exists(), "{what}");
    };
    // the stop does not work
    let out = run_in_home(&mac, &["unpack", back.to_str().unwrap()], &[("JC_UNPACK_OVER", "prova"), ("FAKE_NOSTOP", "1")]);
    assert_eq!(out.status.code(), Some(1), "{}", said(&out));
    assert!(stderr(&out).contains("ritorno fermato"), "{}", stderr(&out));
    unchanged("no stop");
    // the service is gone from the manager but a process holds instance.lock
    let mut holder = Command::new("sleep").arg("60").spawn().unwrap();
    std::fs::write(mac.data().join("instance.lock"), holder.id().to_string()).unwrap();
    let out = run_in_home(&mac, &["unpack", back.to_str().unwrap()], &[("JC_UNPACK_OVER", "prova")]);
    let _ = holder.kill();
    let _ = holder.wait();
    assert_eq!(out.status.code(), Some(1), "{}", said(&out));
    assert!(stderr(&out).contains("ritorno fermato") && stderr(&out).contains("instance.lock"), "{}", stderr(&out));
    unchanged("lock held");
    std::fs::remove_file(mac.data().join("instance.lock")).unwrap();
    // no reason: never overwritten
    let out = run_in_home(&mac, &["unpack", back.to_str().unwrap()], &[]);
    assert_eq!(out.status.code(), Some(1), "{}", said(&out));
    assert!(said(&out).contains("qui c'è già uno stato"), "{}", said(&out));
    unchanged("no reason");
    // a reason on a machine that did not hand over: refused, and it says why
    let fresh = Machine::new("wb-fresh", "Darwin");
    fresh.seed();
    fresh.give_secret();
    let out = run_in_home(&fresh, &["unpack", back.to_str().unwrap()], &[("JC_UNPACK_OVER", "prova")]);
    assert_eq!(out.status.code(), Some(1), "{}", said(&out));
    assert!(said(&out).contains("handoff-out"), "{}", said(&out));
    assert!(prima_dirs(&fresh).is_empty());
}

/// The binary that install will put in service is checked BEFORE anything is placed (on a fresh node and on the way back):
/// a source newer than it ends in exit 1 with the state as it was, not after the state and the role are written. The way
/// back installs with JC_NEW = a fresh copy of the binary the Mac already runs.
#[test]
fn unpack_checks_the_binary_is_fresh_before_placing_anything() {
    // makes the fixture's own binary a stale one (a copy: the real test binary is hard-linked and never touched) and puts
    // a source file after it
    let stale = |m: &Machine| {
        let bin = m.root.join("repo/target/release/jarvis-channels");
        std::fs::remove_file(&bin).unwrap();
        std::fs::copy(BIN, &bin).unwrap();
        let src = m.root.join("repo/src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("x.rs"), "// newer").unwrap();
        let at = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
        std::fs::File::options().write(true).open(src.join("x.rs")).unwrap().set_modified(at).unwrap();
    };
    // a fresh node
    let a = Machine::new("fresh-a", "Linux");
    a.seed();
    let archive = cold_archive(&a);
    let b = Machine::new("fresh-b", "Linux");
    b.give_secret();
    stale(&b);
    let out = b.run(&["unpack", archive.to_str().unwrap()]);
    assert_eq!(out.status.code(), Some(1), "{}", said(&out));
    assert!(stderr(&out).contains("più nuovo del binario"), "{}", stderr(&out));
    assert!(!b.data().join("channels.sqlite").exists() && !b.data().join("host-role").exists() && b.log().is_empty(), "nothing placed: {}", b.log());

    // the way back
    let (mac, _node, back) = way_back("Darwin", "Linux", "fresh");
    stale(&mac);
    let (wa, log) = (dump(&mac.data().join("whatsapp.db")), mac.log());
    let out = run_in_home(&mac, &["unpack", back.to_str().unwrap()], &[("JC_UNPACK_OVER", "prova")]);
    assert_eq!(out.status.code(), Some(1), "{}", said(&out));
    assert!(stderr(&out).contains("più nuovo del binario"), "{}", stderr(&out));
    assert_eq!(dump(&mac.data().join("whatsapp.db")), wa);
    assert!(prima_dirs(&mac).is_empty() && mac.log() == log, "state and service untouched: {}", mac.log());
    // JC_NEW: a fresh copy of the binary the Mac runs (the way back never builds on the Mac)
    let new = mac.root.join("binary-in-service");
    std::fs::copy(mac.data().join("jarvis-channels"), &new).unwrap();
    std::fs::File::options().write(true).open(&new).unwrap().set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(3600)).unwrap();
    Machine::assert_ok(&run_in_home(&mac, &["unpack", back.to_str().unwrap()], &[("JC_UNPACK_OVER", "prova"), ("JC_NEW", new.to_str().unwrap())]));
    assert!(dump(&mac.data().join("whatsapp.db")).contains("dal nodo"));
    assert_eq!(binary_host_role(&mac)["channels"], true);
}

// ---- the primary lease (primary_lease.rs) ----

/// A service that lost the primary lease exits with a code of its own, and both service managers start it again to wait
/// for the lease: a code systemd is told not to restart (`RestartPreventExitStatus`) would leave WhatsApp, Discord and
/// the jobs off until someone restarts it by hand, after an R2 outage or Topics stopped for 5 minutes.
#[test]
fn a_service_that_lost_the_lease_is_started_again_by_systemd_and_launchd() {
    let code = jarvis_channels::primary_lease::LEASE_LOST_EXIT;
    assert_ne!(code, 0, "a clean exit is not a lost lease");
    let a = Machine::new("lease-exit-linux", "Linux");
    Machine::assert_ok(&a.install());
    let unit = std::fs::read_to_string(a.root.join("home/.config/systemd/user/jarvis-channels.service")).unwrap();
    assert!(unit.lines().any(|l| l == "Restart=always"), "{unit}");
    let prevented: Vec<i32> = unit
        .lines()
        .filter_map(|l| l.strip_prefix("RestartPreventExitStatus="))
        .flat_map(|v| v.split_whitespace().filter_map(|c| c.parse().ok()).collect::<Vec<i32>>())
        .collect();
    assert!(!prevented.contains(&code), "exit {code} of a lost lease is in RestartPreventExitStatus {prevented:?}: systemd would leave the service off");
    let m = Machine::new("lease-exit-mac", "Darwin");
    Machine::assert_ok(&m.install());
    let plist = m.root.join("home/Library/LaunchAgents/com.jarvis.channels.plist");
    let out = Command::new("python3").arg("-c").arg("import plistlib,sys; print(repr(plistlib.load(open(sys.argv[1],'rb'))['KeepAlive']))").arg(&plist).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "True", "launchd restarts on any exit only with KeepAlive true");
}

/// The id of the Topics machine names THIS machine: an archive that carried it would make the other machine read the
/// lease as this one, and two services with the same id both send.
#[test]
fn the_lease_machine_id_does_not_travel_with_the_state() {
    for (from, to) in [("Linux", "Darwin"), ("Darwin", "Linux")] {
        let a = Machine::new(&format!("lease-id-{from}-a"), from);
        let b = Machine::new(&format!("lease-id-{to}-b"), to);
        a.seed();
        let env = a.data().join("service.env");
        let mut text = std::fs::read_to_string(&env).unwrap();
        text.push_str("TOPICS_PRIMARY_LEASE_MACHINE_ID=machine-a\nTOPICS_PRIMARY_LEASE_BUCKET=lease-bucket\n");
        std::fs::write(&env, text).unwrap();
        let archive = a.root.join("state.tar.gz");
        Machine::assert_ok(&a.run(&["pack", archive.to_str().unwrap()]));
        b.give_secret();
        // the target already names itself: unpack keeps that
        std::fs::create_dir_all(b.data()).unwrap();
        std::fs::write(b.data().join("service.env"), "TOPICS_PRIMARY_LEASE_MACHINE_ID=machine-b\n").unwrap();
        Machine::assert_ok(&b.run_env(&["unpack", archive.to_str().unwrap()], &[("JC_ALLOW_HOT_ARCHIVE", "1")]));
        let got = std::fs::read_to_string(b.data().join("service.env")).unwrap_or_default();
        let plist = b.root.join("home/Library/LaunchAgents/com.jarvis.channels.plist");
        let got_plist = if plist.exists() {
            String::from_utf8_lossy(&Command::new("python3").arg("-c").arg("import plistlib,sys,json; print(json.dumps(plistlib.load(open(sys.argv[1],'rb'))['EnvironmentVariables']))").arg(&plist).output().unwrap().stdout).into_owned()
        } else {
            String::new()
        };
        assert!(got.contains("TOPICS_PRIMARY_LEASE_BUCKET=lease-bucket"), "{from}->{to}: the rest of the lease settings travel: {got}");
        assert!(!got.contains("machine-a") && !got_plist.contains("machine-a"), "{from}->{to}: the machine id arrived: {got} {got_plist}");
        assert!(got.contains("TOPICS_PRIMARY_LEASE_MACHINE_ID=machine-b"), "{from}->{to}: the target lost its own id: {got}");
    }
}
