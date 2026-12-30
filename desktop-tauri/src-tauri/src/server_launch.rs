//! Starting the bundled server: the process behind `server_fallback.rs`, and the
//! wiring of the boot to it. The command itself is `sidecar_boot::server_command`.

use std::sync::atomic::{AtomicBool, Ordering};

use crate::server_fallback::{self, Exit, Program, Running, Server};
use crate::sidecar_boot::*;
use crate::*;

/// Set once the exit ends the server: none is started after that. Not
/// `crate::QUITTING`, which the tray and Cmd+Q raise to let the windows close.
pub(crate) static SERVER_CLOSING: AtomicBool = AtomicBool::new(false);
/// Set while an update is installed: on Windows the installer ends the server.
pub(crate) static UPDATING: AtomicBool = AtomicBool::new(false);

/// What the server program of this build is (`server-program`).
fn built_program() -> Program {
    if env!("TOPICS_SERVER_PROGRAM") == "rust" {
        Program::Rust
    } else {
        Program::Bun
    }
}

/// A server started from the bundle. Its handle stays in `SIDECAR_CHILD`, so
/// the exit of the app ends it too.
struct Bundled {
    exit: std::sync::Arc<std::sync::OnceLock<Exit>>,
    database_ready: std::sync::Arc<AtomicBool>,
}

impl Running for Bundled {
    fn exit(&mut self) -> Option<Exit> {
        self.exit.get().copied()
    }
    fn kill(&mut self) {
        if let Some(child) = SIDECAR_CHILD.lock().ok().and_then(|mut slot| slot.take()) {
            let _ = child.kill();
        }
    }
    fn database_ready(&mut self) -> bool {
        self.database_ready.load(Ordering::SeqCst)
    }
    fn closing(&self) -> bool {
        SERVER_CLOSING.load(Ordering::SeqCst) || UPDATING.load(Ordering::SeqCst)
    }
}

fn launch_server(app: &tauri::AppHandle, program: Program, port: u16, data_dir: &std::path::Path) -> Option<Server> {
    let cmd = server_command(app, program, port, data_dir)
        .map_err(|e| eprintln!("[sidecar] {} resolve failed: {e}", program.sidecar()))
        .ok()?;
    // Under the lock: a quitting app must not leave behind a server started late.
    let mut slot = SIDECAR_CHILD.lock().ok()?;
    if SERVER_CLOSING.load(Ordering::SeqCst) {
        return None;
    }
    let (mut rx, child) = cmd.spawn().map_err(|e| eprintln!("[sidecar] {} spawn failed: {e}", program.sidecar())).ok()?;
    *slot = Some(child);
    let exit = std::sync::Arc::new(std::sync::OnceLock::new());
    let database_ready = std::sync::Arc::new(AtomicBool::new(false));
    let (ended, ready) = (exit.clone(), database_ready.clone());
    // Drain the sidecar's stdout/stderr so its pipe never fills (which would
    // block the child); log lines to our stderr for field diagnosis.
    tauri::async_runtime::spawn(async move {
        use tauri_plugin_shell::process::CommandEvent;
        while let Some(ev) = rx.recv().await {
            match ev {
                CommandEvent::Stdout(line) => {
                    let line = String::from_utf8_lossy(&line);
                    if line.contains(server_fallback::DATABASE_READY) {
                        ready.store(true, Ordering::SeqCst);
                    }
                    eprintln!("[sidecar] {}", line.trim_end());
                }
                CommandEvent::Stderr(line) => {
                    eprintln!("[sidecar!] {}", String::from_utf8_lossy(&line).trim_end());
                }
                CommandEvent::Terminated(payload) => {
                    eprintln!("[sidecar] terminated: code={:?} signal={:?}", payload.code, payload.signal);
                    let _ = ended.set(Exit { code: payload.code, signal: payload.signal });
                    break;
                }
                _ => {}
            }
        }
        // A channel closed with no word of the end: ended, nobody knows how.
        let _ = ended.set(Exit::default());
    });
    Some(Box::new(Bundled { exit, database_ready }))
}

/// Starts the server of this build on `port` and points the proxy at it.
pub(crate) fn start(app: &tauri::AppHandle, port: u16, data_dir: std::path::PathBuf) {
    // Start it, and wait for it to become healthy (cold DB init + migrations
    // take a moment) — but FIRE-AND-FORGET so it does NOT delay the caller,
    // which starts run_tls_proxy the instant we return. UPSTREAM is set below,
    // so the proxy can bind and start piping immediately; a connection that
    // lands before the server itself binds just fails and the client retries.
    // Previously this wait ran inline before the caller reached run_tls_proxy, so
    // a virgin machine sat on "connecting" for the full cold-start (up to 20s)
    // because the proxy hadn't bound yet. What runs off the boot path is going
    // back to Bun when the Rust server fails, and nudging a reload for a client
    // that connected mid-cold-start.
    let marker = data_dir.join(server_fallback::MARKER);
    let version = env!("CARGO_PKG_VERSION");
    let limits = server_fallback::Limits {
        prepare: server_fallback::prepare_limit(&data_dir.join("data")),
        ..server_fallback::LIMITS
    };
    let nudge = app.clone();
    let app = app.clone();
    let mut launch = move |program| launch_server(&app, program, port, &data_dir);
    // Started here, not off the boot path: with nothing to start, the app falls
    // back to whatever serves the default port.
    let Some(started) = server_fallback::begin(built_program(), &marker, version, &mut launch) else {
        eprintln!("[sidecar] no server could be started — falling back to external target");
        // With the Rust server in the build the person is told: nothing may be there to answer.
        if built_program() == Program::Rust {
            server_fallback::note(server_fallback::Event::Stranded);
        }
        let _ = UPSTREAM.set(Upstream { host: Loopback::V4, port: DEFAULT_UPSTREAM_PORT, tls: true });
        return;
    };
    let _ = UPSTREAM.set(Upstream { host: Loopback::V4, port, tls: false });
    tauri::async_runtime::spawn(async move {
        let probe = || probe_topics_server(Loopback::V4, port, false);
        let mut nudged = false;
        let tell = move |event| {
            eprintln!("[sidecar] {event:?} (:{port})");
            server_fallback::note(event);
            // Nudge the webview to reload now that the upstream is live, so a client
            // that connected during the cold start (and cached a failed fetch)
            // re-fetches. Only for the first answer of this launch: later the
            // client reconnects by itself and `watch_upstream` covers a blank page.
            if let server_fallback::Event::Answered(_) = event {
                if !std::mem::replace(&mut nudged, true) {
                    let h = nudge.clone();
                    let _ = nudge.run_on_main_thread(move || {
                        eval_in_main_webview(&h, COLD_START_RELOAD_JS);
                    });
                }
            }
        };
        server_fallback::supervise(started, &marker, version, limits, launch, probe, tell).await;
    });
}
