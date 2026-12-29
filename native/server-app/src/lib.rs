//! The Topics server without Bun: every crate of the port, wired to the others.
//!
//! One file per crate in `wire/`. Each has the same three functions:
//! `install` builds the services of its crate and puts them in the registry,
//! `router` gives the routes, `start` arms timers and watchers. Boot calls all the
//! `install`s, then all the `router`s, then all the `start`s, so a wiring file may
//! ask for any neighbour from `router` on, and inside its own port methods.

mod registry;
pub mod wire;

use std::path::PathBuf;
use std::sync::Arc;

pub use registry::Registry;
use topics_server_core::Ctx;

/// What a wiring file gets.
pub struct App {
    /// Database (this process is the one writer), folders, caller of the request.
    /// `ctx.bun` answers 501 here: nothing may depend on it.
    pub ctx: Ctx,
    /// The checkout or bundle the server runs from.
    pub root: PathBuf,
    /// The port clients call.
    pub port: u16,
    pub services: Registry,
}

impl App {
    pub fn build(ctx: Ctx, root: PathBuf, port: u16) -> Arc<Self> {
        let app = Arc::new(Self { ctx, root, port, services: Registry::default() });
        wire::install(&app);
        app
    }

    /// Where the client bundle is served from: `TOPICS_PUBLIC_DIR`, as Bun and
    /// `server-rs` read it, or `public/` under the root.
    pub fn public_dir(&self) -> PathBuf {
        public_dir_of(&self.root, std::env::var_os("TOPICS_PUBLIC_DIR"))
    }

    /// Every route of the port. What is missing here is answered 501 by `server-rs`.
    pub fn router(self: &Arc<Self>) -> axum::Router<Ctx> {
        wire::router(self)
    }

    /// Timers and watchers: after the listeners are bound.
    pub fn start(self: &Arc<Self>) {
        wire::start(self)
    }
}

/// For the server's `main`, before anything else: `Some(exit code)` when this
/// process was started as the ai-bridge daemon. Calling it also lets the server
/// start that daemon as its own program.
pub fn ai_bridge_daemon_entry() -> Option<i32> {
    wire::ai_bridge_daemon_entry(std::env::args().skip(1))
}

/// For the server's `main`, before anything else: `Some(exit code)` when this process
/// was started as the Topics MCP server of an agent session. Calling it also lets the
/// server start that bridge as its own program.
pub fn mcp_bridge_entry() -> Option<i32> {
    wire::mcp_bridge_entry(std::env::args().skip(1))
}

/// Says a route or a piece this server has not ported, in the log and in the file
/// the sentinel counts (`scripts/server-sentinel.ts`).
pub fn say_not_ported(what: &str) {
    eprintln!("[solo] not ported: {what}");
    write_not_ported(&topics_server_core::dirs::topics_home(), what, topics_server_core::js::now_ms());
}

/// One line per time it is said: `<epoch ms> <what>`. Only on a machine that was
/// switched to this server: a test or a copy writes nothing in somebody's home.
fn write_not_ported(home: &std::path::Path, what: &str, at: i64) {
    use std::io::Write;
    if !home.join("server-engine").exists() {
        return;
    }
    let file = std::fs::OpenOptions::new().create(true).append(true).open(home.join("server-engine-not-ported.log"));
    if let Err(error) = file.and_then(|mut file| writeln!(file, "{at} {what}")) {
        eprintln!("[solo] the sentinel will not see it: {error}");
    }
}

#[cfg(test)]
mod not_ported_tests {
    #[test]
    fn what_is_not_ported_is_written_where_the_sentinel_reads() {
        let home = std::env::temp_dir().join(format!("not-ported-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        super::write_not_ported(&home, "GET /api/never", 0);
        assert!(!home.join("server-engine-not-ported.log").exists(), "never switched");
        std::fs::write(home.join("server-engine"), "rust\n").unwrap();
        super::write_not_ported(&home, "GET /api/a", 1);
        super::write_not_ported(&home, "POST /api/b", 2);
        let written = std::fs::read_to_string(home.join("server-engine-not-ported.log")).unwrap();
        assert_eq!(written, "1 GET /api/a\n2 POST /api/b\n");
        let _ = std::fs::remove_dir_all(&home);
    }
}

fn public_dir_of(root: &std::path::Path, set: Option<std::ffi::OsString>) -> PathBuf {
    set.filter(|v| !v.is_empty()).map_or_else(|| root.join("public"), PathBuf::from)
}

#[cfg(test)]
mod public_dir_tests {
    #[test]
    fn the_variable_wins_over_the_folder_of_the_checkout() {
        let root = std::path::Path::new("/app/server-rs");
        let run = std::path::PathBuf::from("/run/public");
        assert_eq!(super::public_dir_of(root, Some(run.clone().into_os_string())), run);
        assert_eq!(super::public_dir_of(root, Some("".into())), root.join("public"));
        assert_eq!(super::public_dir_of(root, None), root.join("public"));
    }
}

/// `buildTabPath(parseTabRef(x))`: the permalink of a reference to a tab, or `None`.
pub fn canonical_tab_path(reference: &str) -> Option<String> {
    use topics_server_shared::shared::tab_link::{build_tab_path, parse_tab_ref};

    struct Slugs;
    impl topics_server_shared::ports::TaskSlug for Slugs {
        fn task_id_from_segment(&self, segment: &str) -> String {
            topics_server_tasks::pure::task_slug::task_id_from_segment(segment).to_string()
        }
    }
    build_tab_path(&parse_tab_ref(&Slugs, reference)?)
}
