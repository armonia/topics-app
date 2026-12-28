//! The browser on the PC, with a stand-in for `pw-remote`: a Playwright server
//! of this machine, the real bridge and a real Chromium (BROWSER-ON-PC-01).
//! Skipped, and said so, where Chromium, Bun or `playwright-core` are missing.
//! @covers BROWSER-ON-PC-01
//! @covers BROWSER-LOOPBACK-ENGINE-01
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use topics_server_browser::remote_pc::RemotePc;
use topics_server_browser::*;

/// What `pw-remote -- <command>` does: a server, the command with its address in
/// `PW_TEST_CONNECT_WS_ENDPOINT`, and the server stopped when the command ends.
const SERVE: &str = r#"
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const [core, chromium, note, ...command] = process.argv.slice(2);
const server = await require(core).chromium.launchServer({ headless: true, executablePath: chromium, args: ["--no-sandbox"] });
fs.appendFileSync(note, "up\n");
const child = spawn(command[0], command.slice(1), { stdio: "inherit", env: { ...process.env, PW_TEST_CONNECT_WS_ENDPOINT: server.wsEndpoint() } });
child.on("exit", async (code) => { await server.close(); fs.appendFileSync(note, "down\n"); process.exit(code ?? 1); });
"#;

async fn page(title: &'static str) -> (u16, String) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let body = format!("<!doctype html><title>{title}</title><p>{title}</p>");
                let answer = format!("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                let _ = socket.write_all(answer.as_bytes()).await;
            });
        }
    });
    (port, format!("http://127.0.0.1:{port}/"))
}

fn script(path: &Path, body: &str) {
    std::fs::write(path, body).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

fn on_path(program: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?).map(|dir| dir.join(program)).find(|p| p.is_file())
}

struct Pc {
    dir: PathBuf,
    remote: RemotePc,
    rebuilt: Arc<Mutex<Vec<String>>>,
}

impl Pc {
    /// `command` is the body of the fake `pw-remote`; `{serve}` is the stand-in server.
    fn new(name: &str, exposed: u16, command: Option<&str>) -> Option<Self> {
        let core = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../node_modules/playwright-core");
        let (Ok(chromium), Some(bun), true) = (launch::chromium_path(None), on_path("bun"), core.join("package.json").exists()) else {
            eprintln!("SKIPPED {name}: it needs Chromium, bun and node_modules/playwright-core");
            return None;
        };
        let dir = std::env::temp_dir().join(format!("topics-remote-pc-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("serve.js"), SERVE).unwrap();
        let serve = format!("shift\nexec '{}' '{}' '{}' '{}' '{}' \"$@\"", bun.display(), dir.join("serve.js").display(), core.display(), chromium.display(), dir.join("server.log").display());
        script(&dir.join("pw-remote"), &format!("#!/bin/sh\n{}\n", command.map_or(serve, str::to_owned)));
        let remote = RemotePc {
            pw_remote: dir.join("pw-remote"),
            bun,
            playwright: core.canonicalize().unwrap(),
            exposed: vec![exposed.to_string()],
            log: dir.join("offload.log"),
            wait: Duration::from_secs(60),
        };
        Some(Self { dir, remote, rebuilt: Arc::default() })
    }

    fn engine(&self) -> Arc<ChromiumEngine> {
        let mut cfg = EngineConfig::new(self.dir.join("data"), self.dir.join("app"));
        cfg.cdp_port = 0;
        cfg.remote_pc = Some(self.remote.clone());
        let rebuilt = self.rebuilt.clone();
        ChromiumEngine::new(cfg, EngineHooks { on_rebuilt: Arc::new(move |id| rebuilt.lock().unwrap().push(id.to_owned())), ..EngineHooks::default() })
    }

    fn read(&self, file: &str) -> String {
        std::fs::read_to_string(self.dir.join(file)).unwrap_or_default()
    }
}

impl Drop for Pc {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_page_opens_on_the_pc_and_one_it_cannot_reach_is_rebuilt_here() {
    let ((port, reachable), (_, unreachable)) = (page("Reachable").await, page("Here").await);
    let Some(pc) = Pc::new("both", port, None) else { return };
    let engine = pc.engine();

    let nav = engine.navigate("a", &reachable, None).await.unwrap();
    assert_eq!((nav.title.as_str(), nav.error), ("Reachable", None));
    assert!(pc.read("offload.log").contains("PC(browser agenti)"), "{}", pc.read("offload.log"));
    assert_eq!(engine.evaluate("a", "document.querySelector('p').textContent").await.unwrap(), json!("Reachable"));
    assert!(engine.screenshot("a", ScreenshotOptions::default()).await.unwrap().starts_with(&[0xff, 0xd8]));
    assert!(pc.rebuilt.lock().unwrap().is_empty());

    // A port that is not exposed: the context moves to the engine of this machine.
    let nav = engine.navigate("a", &unreachable, None).await.unwrap();
    assert_eq!((nav.title.as_str(), nav.error), ("Here", None));
    assert_eq!(*pc.rebuilt.lock().unwrap(), ["a"]);
    // It stays here, without being rebuilt again.
    assert_eq!(engine.navigate("a", &reachable, None).await.unwrap().title, "Reachable");
    assert_eq!(pc.rebuilt.lock().unwrap().len(), 1);

    engine.close().await;
    assert_eq!(pc.read("server.log"), "up\ndown\n", "pw-remote ends with the browser");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_address_said_beforehand_never_touches_the_pc() {
    let (_, here) = page("Here").await;
    let Some(pc) = Pc::new("hint", 1, None) else { return };
    let engine = pc.engine();
    engine.expect_url("a", &here);
    assert_eq!(engine.navigate("a", &here, None).await.unwrap().title, "Here");
    assert!(pc.rebuilt.lock().unwrap().is_empty());
    assert_eq!(pc.read("server.log"), "");
    engine.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unreachable_pc_falls_back_here_with_a_line_in_the_log() {
    let (port, url) = page("Fallback").await;
    let Some(pc) = Pc::new("gone", port, Some("echo 'PC does not answer' >&2\nexit 75")) else { return };
    let engine = pc.engine();
    assert_eq!(engine.navigate("a", &url, None).await.unwrap().title, "Fallback");
    let log = pc.read("offload.log");
    assert!(log.contains("LOCALE(browser agenti: PC irraggiungibile, pw-remote uscito 75)"), "{log}");
    engine.close().await;
}

/// The bridge `pw-remote` holds open looks every second for the server that
/// started it, and ends with it: nothing on the PC outlives the Mac.
#[test]
fn the_bridge_on_the_pc_ends_once_its_server_is_gone() {
    if std::process::Command::new("bun").arg("--version").output().is_err() {
        eprintln!("skipped: no bun");
        return;
    }
    let dir = std::env::temp_dir().join(format!("pc-owner-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    // A PC that never answers: only the watch on the owner can end the bridge.
    let core = dir.join("core.js");
    std::fs::write(&core, "exports.chromium = { connect: () => new Promise(() => {}) };").unwrap();
    let bridge = Path::new(env!("CARGO_MANIFEST_DIR")).join("bridge/pc-bridge.js");
    let start = |owner: u32| {
        std::process::Command::new("bun").arg(&bridge).arg(dir.join("out.json")).arg(owner.to_string()).env("TOPICS_PC_PLAYWRIGHT", &core).spawn().unwrap()
    };
    let ended_within = |child: &mut std::process::Child, wait: Duration| {
        let until = std::time::Instant::now() + wait;
        while std::time::Instant::now() < until {
            if let Some(status) = child.try_wait().unwrap() {
                return Some(status.success());
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        None
    };
    let mut alive = start(std::process::id());
    assert_eq!(ended_within(&mut alive, Duration::from_millis(2500)), None, "its server is running");
    let _ = alive.kill();
    let _ = alive.wait();
    let mut gone = std::process::Command::new("true").spawn().unwrap();
    let dead = gone.id();
    gone.wait().unwrap();
    let mut orphan = start(dead);
    let ended = ended_within(&mut orphan, Duration::from_secs(10));
    let _ = orphan.kill();
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(ended, Some(true));
}
