//! The manifest of what the main-node jobs use (docs/principale-manifest.txt) through `cutover.sh pack --stop` and
//! `unpack`: the handoff is refused before anything stops when a script lacks its marker or a job that must follow the
//! main node comes out `mac`; otherwise repos (git bundles), untracked files, state, credentials and scripts travel and
//! are put back at their paths on the node, after its tools and secrets are checked. Temporary HOMEs, fake launchctl and
//! systemctl: never the real service, never the real repos.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");
const SRC: &str = env!("CARGO_MANIFEST_DIR");

struct Machine {
    root: PathBuf,
    os: &'static str,
}

impl Machine {
    /// A machine with a jarvis checkout shaped like the real one (tools/jarvis-channels inside, docs/ at the top), so
    /// that cutover.sh finds docs/ the way it does in service.
    fn new(tag: &str, os: &'static str) -> Machine {
        let root = std::env::temp_dir().join(format!("jc-manifest-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let jc = root.join("jarvis/tools/jarvis-channels");
        for d in ["tools", "scripts", "target/release"] {
            std::fs::create_dir_all(jc.join(d)).unwrap();
        }
        for d in ["jarvis/docs", "fakebin", "tools", "brew", "home"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        std::fs::copy(format!("{SRC}/tools/cutover.sh"), jc.join("tools/cutover.sh")).unwrap();
        for f in ["cron-host-migrate.py", "principale-manifest.py"] {
            std::fs::copy(format!("{SRC}/scripts/{f}"), jc.join("scripts").join(f)).unwrap();
        }
        for f in ["wall.mjs", "bridge.mjs", "quadra.mjs", "egress.mjs", "guest-policy.mjs", "broker.mjs", "run-client.mjs", "gws-guard", "guest-paths.py"] {
            std::fs::copy(format!("{SRC}/tools/{f}"), jc.join("tools").join(f)).unwrap();
        }
        // the wall's test that `install` runs on the Mac before changing anything: a green stand-in (the real one needs
        // sandbox-exec; riavvio.rs `install_refuses_when_the_wall_test_is_red` covers the red one), and node from the
        // PATH of whoever runs the tests, linked where the bare PATH of the script finds it
        std::fs::write(jc.join("tools").join("wall.test.mjs"), "process.exit(0);\n").unwrap();
        let node = String::from_utf8(Command::new("/bin/sh").args(["-c", "command -v node"]).output().unwrap().stdout).unwrap();
        assert!(!node.trim().is_empty(), "the install tests need node on the PATH");
        std::os::unix::fs::symlink(node.trim(), root.join("fakebin/node")).unwrap();
        let new = jc.join("target/release/jarvis-channels");
        std::fs::hard_link(BIN, &new).or_else(|_| std::fs::copy(BIN, &new).map(|_| ())).unwrap();
        let fake = "#!/bin/sh\necho \"$@\" >> \"$FAKE_LOG\"\ncase \"$*\" in\n*disable*|*bootout*) touch \"$FAKE_LOG.stopped\" ;;\n*restart*|*kickstart*) rm -f \"$FAKE_LOG.stopped\" ;;\nesac\nif [ ! -e \"$FAKE_LOG.stopped\" ]; then\n[ \"$1\" != list ] || printf '4242\\t0\\tcom.jarvis.channels\\n'\n[ \"$2\" != show ] || echo 4242\nfi\nexit 0\n";
        for n in ["launchctl", "systemctl", "loginctl"] {
            exe(&root.join("fakebin").join(n), fake);
        }
        // the probe of a SYSTEM unit of the same name is a command of its own: it says nothing and logs nothing
        exe(&root.join("fakebin/systemctl-system"), "#!/bin/sh\nexit 0\n");
        // the real Keychain is never asked by a test: a `security` first on PATH that answers nothing
        exe(&root.join("fakebin/security"), "#!/bin/sh\nexit 44\n");
        let m = Machine { root, os };
        std::fs::create_dir_all(m.data()).unwrap();
        m
    }

    fn home(&self) -> PathBuf {
        self.root.join("home")
    }

    fn data(&self) -> PathBuf {
        if self.os == "Darwin" {
            self.home().join("Library/Application Support/jarvis-channels")
        } else {
            self.home().join(".local/share/jarvis-channels")
        }
    }

    fn log(&self) -> String {
        std::fs::read_to_string(self.root.join("service.log")).unwrap_or_default()
    }

    /// cutover.sh with the manifest of docs/ (JC_PACK_NO_MANIFEST unset). `tools` = the extra folder of commands on PATH.
    fn run(&self, args: &[&str], extra: &[(&str, &str)]) -> Output {
        let git_dir = Path::new(&which("git")).parent().unwrap().to_path_buf();
        // node: the gws guard decrypts credentials.enc with it (unpack checks the key before placing anything)
        let node_dir = Path::new(&which("node")).parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("/usr/bin"));
        Command::new("/bin/sh")
            .arg(self.root.join("jarvis/tools/jarvis-channels/tools/cutover.sh"))
            .args(args)
            .env_clear()
            .env("HOME", self.home())
            .env("PATH", format!("{}:{}:{}:{}:/usr/bin:/bin:/usr/sbin:/sbin", self.root.join("fakebin").display(), self.root.join("tools").display(), git_dir.display(), node_dir.display()))
            .env("JC_OS", self.os)
            .env("JC_BREW_BIN", self.root.join("brew"))
            .env("JC_SIGN_ID", "none")
            .env("JC_HEALTH_CMD", "true")
            .env("JARVIS_CHANNELS_HOME", self.data())
            .env("FAKE_LOG", self.root.join("service.log"))
            .env("JC_SYSTEMCTL_SYSTEM", self.root.join("fakebin/systemctl-system"))
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .env("USER", "tester")
            // pack reads the keys of `keyfile` lines from a fixture folder, never from the Keychain
            .envs(if self.os == "Darwin" { vec![("JC_MANIFEST_SECRETS_OS", "Linux".to_string()), ("JC_SECRETS_DIR", self.root.join("mac-secrets").display().to_string())] } else { vec![] })
            .envs(extra.iter().copied())
            .output()
            .unwrap()
    }
}

impl Drop for Machine {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn which(name: &str) -> String {
    let out = Command::new("/bin/sh").args(["-c", &format!("command -v {name}")]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn exe(p: &Path, body: &str) {
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, body).unwrap();
    std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap();
}

fn write(p: &Path, body: &str) {
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, body).unwrap();
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_SYSTEM", "/dev/null")
        .env("GIT_AUTHOR_NAME", "t")
        .env("GIT_AUTHOR_EMAIL", "t@example.invalid")
        .env("GIT_COMMITTER_NAME", "t")
        .env("GIT_COMMITTER_EMAIL", "t@example.invalid")
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn ok(out: &Output) {
    assert!(out.status.success(), "{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
}

fn stderr(o: &Output) -> String {
    String::from_utf8_lossy(&o.stderr).into_owned()
}

const PUNTO: &str = "aaaa1111-0000-0000-0000-000000000001";
const DECOY: &str = "bbbb2222-0000-0000-0000-000000000002";

/// The Mac at the handoff: a jarvis checkout with an old commit (a Mac-only Punto script) and the commit that makes it
/// portable, an agents checkout, untracked files, state, a credential folder and a script on PATH. Returns the hashes
/// (old, portable) of the jarvis checkout.
fn seed_mac(m: &Machine, punto_argv: serde_json::Value) -> (String, String) {
    let h = m.home();
    let j = h.join(".claude/jarvis");
    std::fs::create_dir_all(&j).unwrap();
    git(&j, &["init", "-q", "-b", "main"]);
    exe(&j.join("scripts/punto/punto"), "#!/bin/sh\nremindctl list\n");
    git(&j, &["add", "-A"]);
    git(&j, &["commit", "-qm", "old"]);
    let old = git(&j, &["rev-parse", "HEAD"]);
    exe(&j.join("scripts/punto/punto"), "#!/bin/sh\n# PORTABLE-PUNTO\necho punto\n");
    git(&j, &["commit", "-qam", "portable"]);
    let new = git(&j, &["rev-parse", "HEAD"]);
    let a = h.join(".topics/agents/jarvis");
    std::fs::create_dir_all(&a).unwrap();
    git(&a, &["init", "-q", "-b", "main"]);
    write(&a.join(".gitignore"), "privato/\nbin/mailwatch-gws-read\n");
    write(&a.join("memory/clienti/tracked.md"), "tracked card\n");
    git(&a, &["add", "-A"]);
    git(&a, &["commit", "-qm", "agents"]);
    // what no repo tracks: an ignored script, an untracked card next to a tracked one, the mailwatch state
    exe(&a.join("bin/mailwatch-gws-read"), "#!/usr/bin/python3\nprint('read only')\n");
    write(&a.join("memory/clienti/untracked.md"), "untracked card\n");
    write(&a.join("privato/mailwatch-state.json"), r#"{"history": {"acct1": "123"}, "alerted": []}"#);
    write(&h.join(".config/gws-one/token.json"), "credential one\n");
    write(&h.join(".config/gws-two/token.json"), "credential two\n");
    // a backup copy of a credential folder and a legacy key file inside one: neither travels
    write(&h.join(".config/gws-one.bak-2026-11-01/token.json"), "old credential\n");
    write(&h.join(".config/gws-one/.encryption_key"), "legacy-key\n");
    // the key gws keeps in the Keychain on the Mac (here a fixture folder standing for it)
    write(&m.root.join("mac-secrets/gws-cli/tester"), "S0VZLWJhc2U2NC1maXh0dXJl\n");
    // a state file readable by everybody on the Mac: private on the node
    std::fs::set_permissions(a.join("privato/mailwatch-state.json"), std::fs::Permissions::from_mode(0o644)).unwrap();
    exe(&m.root.join("fakebin/gws-mail"), "#!/bin/sh\necho gws-mail\n");
    // the channels folder: databases, config, jobs. The decoy is named like the job that must follow the main node and
    // runs a macOS-only tool: only the id marks the job, so it does not stop the handoff
    let d = m.data();
    for db in ["channels.sqlite", "whatsapp.db"] {
        assert!(Command::new("sqlite3").arg(d.join(db)).arg("create table t(v text); insert into t values ('x');").status().unwrap().success());
    }
    write(&d.join("config.json"), "{}");
    let every = serde_json::json!({"kind": "every", "minutes": 60});
    let jobs = serde_json::json!([
        {"id": PUNTO, "name": "giro", "paused": false, "schedule": every, "run": {"kind": "command", "argv": punto_argv}, "deliver": null},
        {"id": DECOY, "name": "Punto per il Mac", "paused": false, "schedule": every, "run": {"kind": "command", "argv": ["osascript", "-e", "beep"]}, "deliver": null},
    ]);
    write(&d.join("jobs.json"), &serde_json::to_string_pretty(&jobs).unwrap());
    write(&m.root.join("jarvis/docs/cron-host-overrides.json"), "{}");
    (old, new)
}

fn manifest(m: &Machine, extra: &str) {
    let body = format!(
        "repo $HOME/.claude/jarvis\nrepo $HOME/.topics/agents/jarvis agents-key\n\
         marker $HOME/.claude/jarvis/scripts/punto/punto PORTABLE-PUNTO Punto portable\n\
         job aaaa1111 Punto\n\
         macjob bbbb2222 the Mac's own Punto\n\
         keyfile gws-cli/$USER gws-cli/encryption-key .encryption_key $HOME/.config/gws-*/\n\
         file $HOME/.topics/agents/jarvis/bin/mailwatch-gws-read\n\
         dir $HOME/.topics/agents/jarvis/memory/clienti/\n\
         file $HOME/.topics/agents/jarvis/privato/mailwatch-state.json\n\
         cred $HOME/.config/gws-*/\n\
         bin gws-mail\n\
         tool git clones\n\
         tool node-tool-x what the jobs run\n\
         tool? optional-tool-y nice to have\n\
         secret topics/agent-token TOPICS_TOKEN\n{extra}"
    );
    write(&m.root.join("jarvis/docs/principale-manifest.txt"), &body);
}

fn portable_punto() -> serde_json::Value {
    serde_json::json!(["/bin/sh", "$HOME/.claude/jarvis/scripts/punto/punto"])
}

/// Nothing changed on a refused handoff: no stop, no trace, no archive.
fn untouched(m: &Machine, archive: &Path, what: &str) {
    assert!(!archive.exists(), "{what}: no archive");
    assert!(!m.log().contains("bootout") && !m.log().contains("disable"), "{what}: the service is not stopped: {}", m.log());
    assert!(!m.data().join("handoff-out").exists(), "{what}: no handoff trace");
}

#[test]
fn pack_stop_refuses_a_checkout_without_the_marker_and_stops_nothing() {
    let m = Machine::new("oldco", "Darwin");
    let (old, _new) = seed_mac(&m, portable_punto());
    manifest(&m, "");
    git(&m.home().join(".claude/jarvis"), &["checkout", "-q", &old]);
    // the job itself is portable (the decoy aside): the refusal comes from the missing marker alone
    write(&m.home().join(".claude/jarvis/scripts/punto/punto"), "#!/bin/sh\necho punto\n");
    let archive = m.root.join("state.tar.gz");
    let out = m.run(&["pack", "--stop", archive.to_str().unwrap()], &[]);
    assert!(!out.status.success(), "an old checkout must stop the handoff");
    assert!(stderr(&out).contains("non contiene «PORTABLE-PUNTO»"), "{}", stderr(&out));
    untouched(&m, &archive, "old checkout");
    // the marker only in the working copy: the bundle carries HEAD, which lacks it, so the node would get the old script
    write(&m.home().join(".claude/jarvis/scripts/punto/punto"), "#!/bin/sh\n# PORTABLE-PUNTO\necho punto\n");
    let out = m.run(&["pack", "--stop", archive.to_str().unwrap()], &[]);
    assert!(!out.status.success() && stderr(&out).contains("è solo nella copia di lavoro, non in HEAD"), "{}", stderr(&out));
    untouched(&m, &archive, "marker not committed");
    // the same content under another history (a squash rewrote every hash): the marker still holds, the handoff goes
    let j = m.home().join(".claude/jarvis");
    git(&j, &["checkout", "-q", "-f", "--orphan", "squashed"]);
    write(&j.join("scripts/punto/punto"), "#!/bin/sh\n# PORTABLE-PUNTO\necho punto\n");
    git(&j, &["add", "-A"]);
    git(&j, &["commit", "-qm", "squashed"]);
    ok(&m.run(&["pack", "--stop", archive.to_str().unwrap()], &[]));
    assert!(archive.exists());
}

#[test]
fn pack_stop_refuses_when_a_job_that_must_follow_the_main_node_comes_out_mac() {
    let m = Machine::new("macjob", "Darwin");
    let (_old, _new) = seed_mac(&m, serde_json::json!(["remindctl", "list"]));
    manifest(&m, "");
    let archive = m.root.join("state.tar.gz");
    let out = m.run(&["pack", "--stop", archive.to_str().unwrap()], &[]);
    assert!(!out.status.success(), "a main job that is mac must stop the handoff");
    let e = stderr(&out);
    assert!(e.contains("job aaaa1111 (Punto) risulta mac") && e.contains("remindctl"), "{e}");
    assert!(!e.contains("bbbb2222"), "the decoy, named like it but with another id, is not checked: {e}");
    untouched(&m, &archive, "mac job");
    // an id the jobs do not have is refused too: a renamed or deleted job is not "fine"
    manifest(&m, "job cccc3333 Guardiano\n");
    let out = m.run(&["pack", "--stop", archive.to_str().unwrap()], &[]);
    assert!(!out.status.success() && stderr(&out).contains("cccc3333 (Guardiano): assente"), "{}", stderr(&out));
    untouched(&m, &archive, "unknown id");
    // a job that must stay on the Mac but comes out principale is refused as well
    write(&m.data().join("jobs.json"), &std::fs::read_to_string(m.data().join("jobs.json")).unwrap().replace("osascript", "true"));
    let out = m.run(&["pack", "--stop", archive.to_str().unwrap()], &[]);
    assert!(!out.status.success() && stderr(&out).contains("bbbb2222 (the Mac's own Punto) deve restare sul Mac"), "{}", stderr(&out));
    untouched(&m, &archive, "mac job moved");
}

#[test]
fn pack_stop_refuses_without_a_manifest_or_with_a_required_item_missing() {
    let m = Machine::new("missing", "Darwin");
    let (_old, _new) = seed_mac(&m, portable_punto());
    let archive = m.root.join("state.tar.gz");
    let out = m.run(&["pack", "--stop", archive.to_str().unwrap()], &[]);
    assert!(!out.status.success() && stderr(&out).contains("manca il manifest"), "{}", stderr(&out));
    untouched(&m, &archive, "no manifest");
    manifest(&m, "");
    std::fs::remove_file(m.home().join(".topics/agents/jarvis/privato/mailwatch-state.json")).unwrap();
    let out = m.run(&["pack", "--stop", archive.to_str().unwrap()], &[]);
    assert!(!out.status.success() && stderr(&out).contains("mailwatch-state.json"), "{}", stderr(&out));
    untouched(&m, &archive, "mailwatch state missing");
}

/// What a node does with the archive: clone every bundle listed in repos/repos.txt (principale-setup.sh does the same
/// with PRINCIPALE_BUNDLES), then unpack.
fn clone_bundles(archive: &Path, node: &Machine) {
    let x = node.root.join("x");
    std::fs::create_dir_all(&x).unwrap();
    assert!(Command::new("tar").arg("-xzf").arg(archive).arg("-C").arg(&x).status().unwrap().success());
    let list = std::fs::read_to_string(x.join("jarvis-channels/repos/repos.txt")).unwrap();
    let mut n = 0;
    for line in list.lines().filter(|l| !l.starts_with('#') && !l.trim().is_empty()) {
        let w: Vec<&str> = line.split_whitespace().collect();
        let dest = node.home().join(w[1].trim_start_matches("$HOME/"));
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();
        let out = Command::new("git").arg("clone").arg("-q").arg(x.join("jarvis-channels/repos").join(w[0])).arg(&dest).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        n += 1;
    }
    assert_eq!(n, 2, "{list}");
}

#[test]
fn the_manifest_travels_and_unpack_puts_every_file_back_after_tools_and_secrets() {
    let mac = Machine::new("mac", "Darwin");
    let (_old, new) = seed_mac(&mac, portable_punto());
    manifest(&mac, "");
    let archive = mac.root.join("state.tar.gz");
    ok(&mac.run(&["pack", "--stop", archive.to_str().unwrap()], &[]));
    assert!(mac.log().contains("bootout"), "the service stopped: {}", mac.log());
    assert_eq!(std::fs::metadata(&archive).unwrap().permissions().mode() & 0o777, 0o600, "the archive holds credentials");
    assert!(mac.data().join("cron-host-overrides.json").exists(), "the machine's overrides are created from docs/");
    let names = String::from_utf8_lossy(&Command::new("tar").arg("-tzf").arg(&archive).output().unwrap().stdout).into_owned();
    for want in ["home/.topics/agents/jarvis/bin/mailwatch-gws-read", "home/.topics/agents/jarvis/memory/clienti/untracked.md",
                 "home/.topics/agents/jarvis/privato/mailwatch-state.json", "home/.config/gws-one/token.json",
                 "home/.config/gws-two/token.json", "home/.local/bin/gws-mail", "repos/claude-jarvis.bundle",
                 "repos/topics-agents-jarvis.bundle", "principale-manifest.txt"] {
        assert!(names.contains(&format!("jarvis-channels/{want}")), "{want} not in the archive:\n{names}");
    }
    assert!(!names.contains("memory/clienti/tracked.md"), "a tracked file comes with the bundle, not twice:\n{names}");
    assert!(!names.contains(".bak-2026-11-01"), "a .bak copy of a credential folder does not travel:\n{names}");
    assert!(!names.contains("gws-one/.encryption_key"), "a key file comes from the secret store, not from the folder:\n{names}");
    assert!(names.contains("jarvis-channels/keys/gws-cli/encryption-key"), "the key travels for the secret store:\n{names}");

    let node = Machine::new("node", "Linux");
    // unpack before the repos: refused, nothing extracted
    let out = node.run(&["unpack", archive.to_str().unwrap()], &[]);
    assert!(!out.status.success() && stderr(&out).contains("manca il checkout $HOME/.claude/jarvis"), "{}", stderr(&out));
    assert!(!node.data().join("channels.sqlite").exists());
    clone_bundles(&archive, &node);
    assert_eq!(git(&node.home().join(".claude/jarvis"), &["rev-parse", "HEAD"]), new, "full branch in the bundle");
    // a required tool or secret missing: refused before anything is extracted, each named with its reason
    let out = node.run(&["unpack", archive.to_str().unwrap()], &[]);
    let e = stderr(&out);
    assert!(!out.status.success(), "{e}");
    assert!(e.contains("strumento da installare: node-tool-x (what the jobs run)") && e.contains("segreto assente: topics/agent-token"), "{e}");
    assert!(e.contains("facoltativo assente: optional-tool-y") , "an optional tool is a warning: {e}");
    assert!(!node.data().join("channels.sqlite").exists(), "nothing extracted");
    exe(&node.root.join("tools/node-tool-x"), "#!/bin/sh\n");
    write(&node.data().join("secrets/topics/agent-token"), "t0k3n\n");
    ok(&node.run(&["unpack", archive.to_str().unwrap()], &[]));
    // every file at its path, byte for byte; credentials 0600; the script of the Mac's PATH in ~/.local/bin
    for rel in [".topics/agents/jarvis/bin/mailwatch-gws-read", ".topics/agents/jarvis/memory/clienti/untracked.md",
                ".topics/agents/jarvis/memory/clienti/tracked.md", ".topics/agents/jarvis/privato/mailwatch-state.json",
                ".config/gws-one/token.json", ".config/gws-two/token.json"] {
        assert_eq!(std::fs::read(node.home().join(rel)).unwrap(), std::fs::read(mac.home().join(rel)).unwrap(), "{rel}");
    }
    let mode = |p: PathBuf| std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(node.home().join(".config/gws-one/token.json")), 0o600);
    assert_eq!(mode(node.home().join(".topics/agents/jarvis/privato/mailwatch-state.json")), 0o600, "0644 on the Mac, private here");
    assert_eq!(mode(node.data().join("whatsapp.db")), 0o600);
    // the gws key: in the secret store (0600), and every gws folder reads it through a link
    let store = node.data().join("secrets/gws-cli/encryption-key");
    assert_eq!(std::fs::read(&store).unwrap(), b"S0VZLWJhc2U2NC1maXh0dXJl");
    assert_eq!(mode(store.clone()), 0o600);
    for d in ["gws-one", "gws-two"] {
        assert_eq!(std::fs::read_link(node.home().join(".config").join(d).join(".encryption_key")).unwrap(), store, "{d}");
    }
    assert!(!node.home().join(".config/gws-one.bak-2026-11-01").exists());
    // the scheduler's list of secrets for the jobs (names, no values), and gws told to read its key from the file
    assert!(std::fs::read_to_string(node.data().join("job-secrets")).unwrap().contains("TOPICS_TOKEN topics/agent-token\n"));
    assert!(std::fs::read_to_string(node.data().join("service.env")).unwrap_or_default().contains("GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND=file"));
    assert!(!node.data().join("keys").exists(), "the archive's keys folder is gone");
    assert_eq!(std::fs::read(node.home().join(".local/bin/gws-mail")).unwrap(), b"#!/bin/sh\necho gws-mail\n");
    assert!(!node.data().join("home").exists() && !node.data().join("repos").exists(), "nothing left in the data folder");
    // the jobs: the migrated file names the main job principale and the decoy mac
    let jobs: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(node.data().join("jobs.json")).unwrap()).unwrap();
    let host = |id: &str| jobs.as_array().unwrap().iter().find(|j| j["id"] == id).unwrap()["host"].clone();
    assert_eq!((host(PUNTO), host(DECOY)), (serde_json::json!("principale"), serde_json::json!("mac")));
}

#[test]
fn unpack_refuses_a_conflicting_file_and_places_nothing() {
    let mac = Machine::new("cmac", "Darwin");
    let (_old, _new) = seed_mac(&mac, portable_punto());
    manifest(&mac, "");
    let archive = mac.root.join("state.tar.gz");
    ok(&mac.run(&["pack", "--stop", archive.to_str().unwrap()], &[]));
    let node = Machine::new("cnode", "Linux");
    clone_bundles(&archive, &node);
    exe(&node.root.join("tools/node-tool-x"), "#!/bin/sh\n");
    write(&node.data().join("secrets/topics/agent-token"), "t0k3n\n");
    write(&node.home().join(".topics/agents/jarvis/privato/mailwatch-state.json"), "{\"history\": {}}");
    let out = node.run(&["unpack", archive.to_str().unwrap()], &[]);
    assert!(!out.status.success() && stderr(&out).contains("mailwatch-state.json esiste già ed è diverso"), "{}", stderr(&out));
    assert!(!node.home().join(".topics/agents/jarvis/bin/mailwatch-gws-read").exists(), "nothing placed");
    assert!(!node.data().join("channels.sqlite").exists() && !node.log().contains("restart"), "state removed, nothing started");
}

/// A `security` that finds the gws item but refuses to give its value (a denied Keychain prompt, or no session to show
/// it): `-w` fails. Each call is written to the service log, so the order against the stop is visible.
const SECURITY_NO_VALUE: &str = "#!/bin/sh\necho \"security $*\" >> \"$FAKE_LOG\"\ncase \" $* \" in *' -w '*) exit 51 ;; esac\nexit 0\n";

#[test]
fn pack_stop_reads_the_gws_key_before_the_stop_and_a_denied_read_leaves_the_service_on() {
    let m = Machine::new("kcdeny", "Darwin");
    let (_old, _new) = seed_mac(&m, portable_punto());
    manifest(&m, "");
    exe(&m.root.join("fakebin/security"), SECURITY_NO_VALUE);
    let archive = m.root.join("state.tar.gz");
    // the Keychain of macOS answers the keyfile line here (the other tests read a fixture folder)
    let out = m.run(&["pack", "--stop", archive.to_str().unwrap()], &[("JC_MANIFEST_SECRETS_OS", "Darwin")]);
    let e = stderr(&out);
    assert!(!out.status.success(), "a key that cannot be read must stop the handoff: {e}");
    assert!(e.contains("gws-cli/tester") && e.contains("servizio lasciato acceso"), "{e}");
    assert!(m.log().contains("find-generic-password -s gws-cli -a tester -w"), "the value was asked: {}", m.log());
    untouched(&m, &archive, "key not readable");
    assert!(!m.data().join("host-role-floor").exists(), "no epoch raised");
    // the same Keychain giving the value: read before the stop, then into the archive (a fresh log for the order)
    std::fs::remove_file(m.root.join("service.log")).ok();
    exe(&m.root.join("fakebin/security"), "#!/bin/sh\necho \"security $*\" >> \"$FAKE_LOG\"\ncase \" $* \" in *' -w '*) echo a2V5LWZyb20ta2V5Y2hhaW4= ;; esac\nexit 0\n");
    ok(&m.run(&["pack", "--stop", archive.to_str().unwrap()], &[("JC_MANIFEST_SECRETS_OS", "Darwin")]));
    let log = m.log();
    let (read, stop) = (log.find("-a tester -w").unwrap(), log.find("bootout").unwrap());
    assert!(read < stop, "the key is read before the service stops:\n{log}");
    let key = Command::new("tar").arg("-xzOf").arg(&archive).arg("jarvis-channels/keys/gws-cli/encryption-key").output().unwrap();
    assert_eq!(String::from_utf8_lossy(&key.stdout), "a2V5LWZyb20ta2V5Y2hhaW4=");
}

/// credentials.enc as gws 0.22.5 writes it (12-byte nonce, AES-256-GCM ciphertext and tag) with a base64 key, made by
/// node's crypto. Returns the key.
fn gws_credentials(dir: &Path, key: Option<&str>) -> String {
    std::fs::create_dir_all(dir).unwrap();
    let js = "const c=require('crypto'),fs=require('fs');const k=process.argv[2]?Buffer.from(process.argv[2],'base64'):c.randomBytes(32);\
              const n=c.randomBytes(12),e=c.createCipheriv('aes-256-gcm',k,n);const b=Buffer.concat([e.update('{\"refresh_token\":\"fake\"}'),e.final()]);\
              fs.writeFileSync(process.argv[1],Buffer.concat([n,b,e.getAuthTag()]));console.log(k.toString('base64'))";
    let out = Command::new(which("node")).arg("-e").arg(js).arg(dir.join("credentials.enc")).args(key).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

#[test]
fn unpack_checks_the_gws_key_opens_every_folder_keeps_a_backup_and_puts_the_guard_in_front() {
    let mac = Machine::new("gmac", "Darwin");
    let (_old, _new) = seed_mac(&mac, portable_punto());
    manifest(&mac, "cred? $HOME/.config/gws/\n");
    // the default folder of gws is served by the key too (second folder of the keyfile line)
    let body = std::fs::read_to_string(mac.root.join("jarvis/docs/principale-manifest.txt")).unwrap()
        .replace(".encryption_key $HOME/.config/gws-*/\n", ".encryption_key $HOME/.config/gws-*/ $HOME/.config/gws/\n");
    write(&mac.root.join("jarvis/docs/principale-manifest.txt"), &body);
    let key = gws_credentials(&mac.home().join(".config/gws-one"), None);
    gws_credentials(&mac.home().join(".config/gws"), Some(&key));
    write(&mac.home().join(".config/gws-one/token_cache.json"), "cache\n");
    // the Mac's Keychain gives a key that does NOT open gws-one: refused on the node before anything is placed
    let other = Command::new(which("node")).arg("-e").arg("console.log(require('crypto').randomBytes(32).toString('base64'))").output().unwrap();
    write(&mac.root.join("mac-secrets/gws-cli/tester"), String::from_utf8_lossy(&other.stdout).trim());
    let archive = mac.root.join("state.tar.gz");
    ok(&mac.run(&["pack", "--stop", archive.to_str().unwrap()], &[]));
    let node = Machine::new("gnode", "Linux");
    clone_bundles(&archive, &node);
    exe(&node.root.join("tools/node-tool-x"), "#!/bin/sh\n");
    write(&node.data().join("secrets/topics/agent-token"), "t0k3n\n");
    let out = node.run(&["unpack", archive.to_str().unwrap()], &[]);
    assert!(!out.status.success() && stderr(&out).contains("non apre $HOME/.config/gws-one"), "{}", stderr(&out));
    assert!(!node.home().join(".config/gws-one/credentials.enc").exists(), "nothing placed");
    assert!(!node.data().join("channels.sqlite").exists() && !node.log().contains("restart"), "nothing started");

    // the right key: a new handoff from a fresh Mac copy of the same home
    let mac2 = Machine::new("gmac2", "Darwin");
    let (_o, _n) = seed_mac(&mac2, portable_punto());
    write(&mac2.root.join("jarvis/docs/principale-manifest.txt"), &body);
    gws_credentials(&mac2.home().join(".config/gws-one"), Some(&key));
    gws_credentials(&mac2.home().join(".config/gws"), Some(&key));
    write(&mac2.home().join(".config/gws-one/token_cache.json"), "cache\n");
    write(&mac2.root.join("mac-secrets/gws-cli/tester"), &key);
    let archive = mac2.root.join("state.tar.gz");
    ok(&mac2.run(&["pack", "--stop", archive.to_str().unwrap()], &[]));
    let node = Machine::new("gnode2", "Linux");
    clone_bundles(&archive, &node);
    exe(&node.root.join("tools/node-tool-x"), "#!/bin/sh\n");
    write(&node.data().join("secrets/topics/agent-token"), "t0k3n\n");
    // a real gws in ~/.local/bin would be shadowed by the guard: refused, nothing extracted
    exe(&node.home().join(".local/bin/gws"), "#!/bin/sh\necho real gws\n");
    let out = node.run(&["unpack", archive.to_str().unwrap()], &[]);
    assert!(!out.status.success() && stderr(&out).contains("c'è un gws vero"), "{}", stderr(&out));
    assert!(!node.data().join("channels.sqlite").exists());
    std::fs::remove_file(node.home().join(".local/bin/gws")).unwrap();
    ok(&node.run(&["unpack", archive.to_str().unwrap()], &[]));
    let store = node.data().join("secrets/gws-cli/encryption-key");
    for d in ["gws-one", "gws-two", "gws"] {
        assert_eq!(std::fs::read_link(node.home().join(".config").join(d).join(".encryption_key")).unwrap(), store, "{d}: linked");
    }
    // the backup: every file of the folders the key serves, 0600, out of the gws folders
    let mode = |p: PathBuf| std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
    for rel in [".config/gws-one/credentials.enc", ".config/gws-one/token_cache.json", ".config/gws/credentials.enc", ".config/gws-two/token.json"] {
        let b = node.data().join("credential-backup").join(rel);
        assert_eq!(std::fs::read(&b).unwrap(), std::fs::read(node.home().join(rel)).unwrap(), "{rel}");
        assert_eq!(mode(b), 0o600, "{rel}");
    }
    assert!(!node.data().join("credential-backup/.config/gws-one/.encryption_key").exists(), "the key is not in the backup");
    // the guard in front of gws on the node, from the jarvis checkout
    let guard = std::fs::read_link(node.home().join(".local/bin/gws")).unwrap();
    assert!(guard.ends_with("tools/jarvis-channels/tools/gws-guard"), "{}", guard.display());
}

// ---- repos left out of the archive, and the way back onto the Mac that handed over ----

fn names_of(archive: &Path) -> String {
    String::from_utf8_lossy(&Command::new("tar").arg("-tzf").arg(archive).output().unwrap().stdout).into_owned()
}

fn rows(db: &Path) -> String {
    String::from_utf8_lossy(&Command::new("sqlite3").arg(db).arg("select v from t order by rowid").output().unwrap().stdout).into_owned()
}

/// JC_PACK_NO_REPOS="reason": no bundles in the archive (the receiver keeps its checkouts), the files travel as always, and
/// a repo that is not there still stops the pack.
#[test]
fn pack_with_no_repos_leaves_the_bundles_out_and_still_checks_the_repos() {
    let mac = Machine::new("norepos", "Darwin");
    let (_old, _new) = seed_mac(&mac, portable_punto());
    manifest(&mac, "");
    let archive = mac.root.join("state.tar.gz");
    let no = [("JC_PACK_NO_REPOS", "the receiver has its checkouts")];
    ok(&mac.run(&["pack", archive.to_str().unwrap()], &no));
    let names = names_of(&archive);
    assert!(!names.contains("jarvis-channels/repos"), "no repos/ in the archive:\n{names}");
    for want in ["home/.topics/agents/jarvis/privato/mailwatch-state.json", "home/.config/gws-one/token.json", "principale-manifest.txt"] {
        assert!(names.contains(&format!("jarvis-channels/{want}")), "{want} not in the archive:\n{names}");
    }
    // without the variable the bundles are there, as before
    ok(&mac.run(&["pack", archive.to_str().unwrap()], &[]));
    assert!(names_of(&archive).contains("jarvis-channels/repos/claude-jarvis.bundle"));
    // a repo that is gone is not "left out": the pack refuses
    std::fs::remove_dir_all(mac.home().join(".topics/agents/jarvis/.git")).unwrap();
    std::fs::remove_file(&archive).unwrap();
    let out = mac.run(&["pack", archive.to_str().unwrap()], &no);
    assert!(!out.status.success() && stderr(&out).contains("repo assente"), "{}", stderr(&out));
    assert!(!archive.exists());
}

/// The Mac that handed over (`mac` role, its service running again), the node that took the state and made it grow, and
/// the archive the node packs for the way back (`JC_PACK_NO_REPOS`).
fn manifest_way_back(tag: &str) -> (Machine, Machine, PathBuf, String) {
    let mac = Machine::new(&format!("wb-mac-{tag}"), "Darwin");
    let (_old, new) = seed_mac(&mac, portable_punto());
    manifest(&mac, "");
    let go = mac.root.join("go.tar.gz");
    ok(&mac.run(&["pack", "--stop", go.to_str().unwrap()], &[]));
    let node = Machine::new(&format!("wb-node-{tag}"), "Linux");
    clone_bundles(&go, &node);
    exe(&node.root.join("tools/node-tool-x"), "#!/bin/sh\n");
    exe(&node.root.join("tools/gws-mail"), "#!/bin/sh\necho gws-mail\n");
    write(&node.data().join("secrets/topics/agent-token"), "t0k3n\n");
    ok(&node.run(&["unpack", go.to_str().unwrap()], &[]));
    // the Mac runs its own jobs again, no channel: its service is ON when the way back arrives
    let svc = mac.data().join("jarvis-channels");
    std::fs::copy(BIN, &svc).unwrap();
    std::fs::set_permissions(&svc, std::fs::Permissions::from_mode(0o755)).unwrap();
    ok(&mac.run(&["mac-role"], &[("JC_RELAY_NONE", "test without a main node")]));
    // the node ran: WhatsApp moved on, the mailwatch state too, a new card
    assert!(Command::new("sqlite3").arg(node.data().join("whatsapp.db")).arg("insert into t values ('dal nodo')").status().unwrap().success());
    write(&node.home().join(".topics/agents/jarvis/privato/mailwatch-state.json"), r#"{"history": {"acct1": "999"}, "alerted": []}"#);
    write(&node.home().join(".topics/agents/jarvis/memory/clienti/dal-nodo.md"), "card of the node\n");
    // the node packs with its own manifest, tools and the key it reads from its secret store
    manifest(&node, "");
    write(&node.root.join("jarvis/docs/cron-host-overrides.json"), "{}");
    write(&node.data().join("secrets/gws-cli/tester"), "S0VZLWJhc2U2NC1maXh0dXJl\n");
    let back = node.root.join("ritorno.tar.gz");
    ok(&node.run(&["pack", "--stop", back.to_str().unwrap()], &[("JC_PACK_NO_REPOS", "the Mac keeps its checkouts")]));
    assert!(!names_of(&back).contains("jarvis-channels/repos"), "{}", names_of(&back));
    // what the Mac needs to open it: the Keychain answers, its tool is there, the old gws key file of the fixture is gone
    exe(&mac.root.join("fakebin/security"), "#!/bin/sh\nexit 0\n");
    exe(&mac.root.join("tools/node-tool-x"), "#!/bin/sh\n");
    std::fs::remove_file(mac.home().join(".config/gws-one/.encryption_key")).unwrap();
    (mac, node, back, new)
}

/// The way back lands on the Mac that handed over: its service is stopped first, the node's WhatsApp and files are placed,
/// what it had goes to prima-<epoch>/ (state files and the home files that differ), the checkouts it keeps, role `tutti`.
#[test]
fn the_way_back_lands_on_the_mac_that_handed_over_and_keeps_its_older_files() {
    let (mac, node, back, head) = manifest_way_back("ok");
    let state = ".topics/agents/jarvis/privato/mailwatch-state.json";
    let (old_state, old_role) = (std::fs::read_to_string(mac.home().join(state)).unwrap(), std::fs::read_to_string(mac.data().join("host-role")).unwrap());
    assert!(old_role.contains("\"mac\""), "{old_role}");
    let log_len = mac.log().len();
    ok(&mac.run(&["unpack", back.to_str().unwrap()], &[("JC_UNPACK_OVER", "ritorno dal nodo (prova)")]));
    // stopped, then started
    let after = mac.log()[log_len..].to_string();
    assert!(after.find("bootout").unwrap() < after.rfind("kickstart").unwrap(), "{after}");
    // WhatsApp and the files of the node are the Mac's now; the Mac's checkouts are the ones it had
    assert_eq!(rows(&mac.data().join("whatsapp.db")), rows(&node.data().join("whatsapp.db")));
    assert!(rows(&mac.data().join("whatsapp.db")).contains("dal nodo"));
    assert_eq!(std::fs::read_to_string(mac.home().join(state)).unwrap(), r#"{"history": {"acct1": "999"}, "alerted": []}"#);
    assert_eq!(std::fs::read_to_string(mac.home().join(".topics/agents/jarvis/memory/clienti/dal-nodo.md")).unwrap(), "card of the node\n");
    assert_eq!(git(&mac.home().join(".claude/jarvis"), &["rev-parse", "HEAD"]), head, "the checkout of the Mac is untouched");
    assert!(!mac.data().join("repos").exists() && !mac.data().join("home").exists() && !mac.data().join("keys").exists());
    // the older files stay in one prima-<epoch>/ folder: state files and the home file that differed
    let prima: Vec<PathBuf> = std::fs::read_dir(mac.data()).unwrap().flatten().map(|e| e.path()).filter(|p| p.file_name().unwrap().to_string_lossy().starts_with("prima-")).collect();
    assert_eq!(prima.len(), 1, "{prima:?}");
    assert_eq!(std::fs::read_to_string(prima[0].join("home").join(state)).unwrap(), old_state, "the Mac's own copy of the home file");
    assert_eq!(std::fs::read_to_string(prima[0].join("host-role")).unwrap(), old_role);
    assert!(!rows(&prima[0].join("whatsapp.db")).contains("dal nodo"), "the Mac's old session is kept as it was");
    // role tutti above every earlier epoch (Mac handoff 1, node handoff 2), no handoff mark, the file private
    let role: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(mac.data().join("host-role")).unwrap()).unwrap();
    assert_eq!((role["role"].as_str(), role["epoch"].as_u64()), (Some("tutti"), Some(3)), "{role}");
    assert!(!mac.data().join("handoff-out").exists());
    assert_eq!(std::fs::metadata(mac.home().join(state)).unwrap().permissions().mode() & 0o777, 0o600);
    assert!(mac.data().join("credential-backup/.config/gws-one/token.json").exists());
    // the node's service.env carried gws's "read the key from a file" switch: on the Mac gws keeps using its Keychain, so the
    // variable is in neither service.env nor the plist rebuilt for the service
    const FILE_BACKEND: &str = "GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND";
    assert!(std::fs::read_to_string(node.data().join("service.env")).unwrap().contains(FILE_BACKEND), "the node does set it");
    assert!(!std::fs::read_to_string(mac.data().join("service.env")).unwrap_or_default().contains(FILE_BACKEND), "service.env of the Mac");
    let plist = std::fs::read_to_string(mac.home().join("Library/LaunchAgents/com.jarvis.channels.plist")).unwrap();
    assert!(!plist.contains(FILE_BACKEND), "plist of the Mac:\n{plist}");
}

/// A gws key that differs in the Mac's secret store is still refused on the way back: nothing of the node is kept, the Mac
/// has its state and its older files as they were, and its service stays stopped (said).
#[test]
fn the_way_back_still_refuses_a_different_gws_key_and_puts_the_old_state_back() {
    let (mac, _node, back, _head) = manifest_way_back("key");
    write(&mac.root.join("mac-secrets/gws-cli/encryption-key"), "another-key\n");
    let state = ".topics/agents/jarvis/privato/mailwatch-state.json";
    let (old_state, old_role, old_rows) = (std::fs::read_to_string(mac.home().join(state)).unwrap(), std::fs::read_to_string(mac.data().join("host-role")).unwrap(), rows(&mac.data().join("whatsapp.db")));
    let out = mac.run(&["unpack", back.to_str().unwrap()], &[("JC_UNPACK_OVER", "ritorno dal nodo (prova)")]);
    assert_eq!(out.status.code(), Some(1), "{}{}", String::from_utf8_lossy(&out.stdout), stderr(&out));
    assert!(stderr(&out).contains("gws-cli/encryption-key esiste già nel deposito ed è diverso"), "{}", stderr(&out));
    assert!(stderr(&out).contains("stato di prima rimesso"), "{}", stderr(&out));
    assert_eq!(rows(&mac.data().join("whatsapp.db")), old_rows);
    assert_eq!(std::fs::read_to_string(mac.data().join("host-role")).unwrap(), old_role);
    assert_eq!(std::fs::read_to_string(mac.home().join(state)).unwrap(), old_state);
    assert!(mac.data().join("handoff-out").exists() || old_role.contains("\"mac\""));
    assert!(!mac.home().join(".topics/agents/jarvis/memory/clienti/dal-nodo.md").exists(), "nothing of the node placed");
    let left: Vec<String> = std::fs::read_dir(mac.data()).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.starts_with("prima-") || n == "MANIFEST" || n == "home").collect();
    assert!(left.is_empty(), "no leftovers: {left:?}");
}
