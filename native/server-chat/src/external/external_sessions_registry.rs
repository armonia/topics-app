//! `server/lib/external-sessions-registry.ts`: the census of all external
//! sessions. The providers are a list; the Claude Code and Codex scanners belong
//! to other crates and are handed in.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;

use super::external_jcode_sessions::{JcodeScan, JcodeScanner};
use crate::ports::{ExternalSession, ScanOptions, SessionProjects};

/// One scanner: the sessions one CLI has opened.
pub struct SessionProvider {
    pub name: &'static str,
    #[allow(clippy::type_complexity)]
    pub scan: Box<dyn Fn(&ScanOptions) -> Result<Vec<ExternalSession>, String> + Send + Sync>,
}

/// `PROVIDERS`: Claude Code, jcode, Codex, in the order that wins a duplicate id.
/// `claude` and `codex` are the scanners of their own crates.
pub fn default_providers(
    claude: SessionProvider,
    codex: SessionProvider,
    jcode_dir: PathBuf,
    projects: Arc<dyn SessionProjects>,
) -> Vec<SessionProvider> {
    let scanner = JcodeScanner::default();
    let jcode = SessionProvider {
        name: "jcode",
        scan: Box::new(move |opts| {
            let scan = JcodeScan {
                sessions_dir: jcode_dir.clone(),
                now_ms: opts.now_ms.unwrap_or_else(|| topics_server_core::js::now_ms() as f64),
                active_ms: opts.active_ms,
                window_ms: opts.window_ms,
                limit: None,
                candidate_paths: opts.candidate_paths.clone(),
                listing_max_age: opts.listing_max_age,
            };
            Ok(scanner.scan(&scan, projects.as_ref()))
        }),
    };
    vec![claude, jcode, codex]
}

/// The union of every provider, most recent first, without the sessions Topics
/// owns. A provider that fails costs only its own sessions.
pub fn scan_all_external_sessions(providers: &[SessionProvider], opts: &ScanOptions, log: &dyn Fn(&str, &str)) -> Vec<ExternalSession> {
    let mut out: Vec<ExternalSession> = Vec::new();
    let mut seen = HashSet::new();
    for provider in providers {
        let found = match (provider.scan)(opts) {
            Ok(found) => found,
            Err(error) => {
                log(&format!("scanner \"{}\" fallito", provider.name), &error); // allow-italian: log line of the original
                continue;
            }
        };
        for session in found {
            if !opts.known_session_ids.contains(&session.session_id) && seen.insert(session.session_id.clone()) {
                out.push(session);
            }
        }
    }
    out.sort_by(|a, b| b.last_activity_ms.total_cmp(&a.last_activity_ms));
    out
}
