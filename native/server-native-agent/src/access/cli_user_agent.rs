//! The `user-agent` presented to Anthropic (`cli-user-agent.ts`): the API gates
//! models on the CLI version, so it follows the installed CLI.

use std::path::PathBuf;
use std::sync::OnceLock;

/// The minimum known to be accepted for every current default model.
pub const CLAUDE_CLI_VERSION_FLOOR: &str = "2.1.280";

fn parts(version: &str) -> Option<[f64; 3]> {
    let mut split = version.split('.');
    let mut out = [0.0; 3];
    for slot in &mut out {
        let part = split.next().filter(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))?;
        *slot = part.parse().ok()?;
    }
    split.next().is_none().then_some(out)
}

/// The highest of the candidates and the floor.
pub fn pick_cli_version(installed: &[String], floor: &str) -> String {
    let mut best = floor.to_string();
    let mut best_parts = parts(floor).unwrap_or_default();
    for v in installed {
        if let Some(p) = parts(v).filter(|p| *p > best_parts) {
            best = v.clone();
            best_parts = p;
        }
    }
    best
}

/// Read once per process.
pub struct CliUserAgent {
    versions_dir: PathBuf,
    cached: OnceLock<String>,
}

impl CliUserAgent {
    pub fn new(versions_dir: PathBuf) -> Self {
        Self { versions_dir, cached: OnceLock::new() }
    }

    /// The native installer's folder under `home`.
    pub fn under(home: PathBuf) -> Self {
        Self::new(home.join(".local").join("share").join("claude").join("versions"))
    }

    pub fn value(&self) -> String {
        self.cached
            .get_or_init(|| {
                let installed: Vec<String> = std::fs::read_dir(&self.versions_dir)
                    .map(|dir| dir.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect())
                    .unwrap_or_default();
                format!("claude-cli/{} (external, cli)", pick_cli_version(&installed, CLAUDE_CLI_VERSION_FLOOR))
            })
            .clone()
    }
}
