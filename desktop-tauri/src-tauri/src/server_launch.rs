//! Starting the bundled server: the process behind `server_supervisor.rs`, and the
//! wiring of the boot to it. The command itself is `sidecar_boot::server_command`.

use std::sync::atomic::{AtomicBool, Ordering};

use crate::server_supervisor::{self, Exit, Running, Server, SIDECAR};
use crate::sidecar_boot::*;
use crate::*;

/// Set once the exit ends the server: none is started after that. Not
/// `crate::QUITTING`, which the tray and Cmd+Q raise to let the windows close.
pub(crate) static SERVER_CLOSING: AtomicBool = AtomicBool::new(false);
/// Set while an update is installed: on Windows the installer ends the server.
pub(crate) static UPDATING: AtomicBool = AtomicBool::new(false);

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
}

/// Is the app itself closing the server, for a quit or an update?
fn closing() -> bool {
    SERVER_CLOSING.load(Ordering::SeqCst) || UPDATING.load(Ordering::SeqCst)
}

fn launch_server(app: &tauri::AppHandle, port: u16, data_dir: &std::path::Path) -> Option<Server> {
    let cmd = server_command(app, port, data_dir)
        .map_err(|e| eprintln!("[sidecar] {SIDECAR} resolve failed: {e}"))
        .ok()?;
    // Under the lock: a quitting app must not leave behind a server started late.
    let mut slot = SIDECAR_CHILD.lock().ok()?;
    if SERVER_CLOSING.load(Ordering::SeqCst) {
        return None;
    }
    let (mut rx, child) = cmd.spawn().map_err(|e| eprintln!("[sidecar] {SIDECAR} spawn failed: {e}")).ok()?;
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
                    if line.contains(server_supervisor::DATABASE_READY) {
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

/// Starts the bundled server on `port` and points the proxy at it.
pub(crate) fn start(app: &tauri::AppHandle, port: u16, data_dir: std::path::PathBuf) {
    // FIRE-AND-FORGET, so it does NOT delay the caller, which starts
    // run_tls_proxy the instant we return: a cold start (database init and
    // migrations) takes a moment. UPSTREAM is set here, so the proxy binds and
    // pipes at once; a connection that lands before the server binds fails and
    // the client retries. Starting again a server that fails, and nudging a
    // reload for a client that connected mid cold start, happen off the boot path.
    let limits = server_supervisor::Limits {
        prepare: server_supervisor::prepare_limit(&data_dir.join("data")),
        ..server_supervisor::LIMITS
    };
    let nudge = app.clone();
    let app = app.clone();
    let launch = move || launch_server(&app, port, &data_dir);
    let _ = UPSTREAM.set(Upstream { host: Loopback::V4, port, tls: false });
    tauri::async_runtime::spawn(async move {
        let probe = || probe_topics_server(Loopback::V4, port, false);
        let mut nudged = false;
        let tell = move |event| {
            eprintln!("[sidecar] {event:?} (:{port})");
            // Nudge the webview to reload now that the upstream is live, so a client
            // that connected during the cold start (and cached a failed fetch)
            // re-fetches. Only for the first answer of this launch: later the
            // client reconnects by itself and `watch_upstream` covers a blank page.
            if event == server_supervisor::Event::Answered && !std::mem::replace(&mut nudged, true) {
                let h = nudge.clone();
                let _ = nudge.run_on_main_thread(move || {
                    eval_in_main_webview(&h, COLD_START_RELOAD_JS);
                });
            }
        };
        let control = &server_supervisor::CONTROL;
        let retried = || async {
            control.retried(limits.pause).await;
            true
        };
        server_supervisor::supervise(control, limits, closing, launch, probe, tell, retried).await;
    });
}
