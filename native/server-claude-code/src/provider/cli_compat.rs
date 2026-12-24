//! Does the installed CLI speak as we do? (`providers/claude/cli-compat.ts`).
//! A diagnosis, never a gate.

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use topics_server_core::js::number;

const MIN_SUPPORTED_CLI: &str = "2.1.220";

struct FlagWindow {
    flag: &'static str,
    introduced_in: Option<&'static str>,
    removed_in: Option<&'static str>,
    breaks: &'static str,
}

/// The version where `--bare` becomes the default of `-p`, once known.
const BARE_DEFAULT_IN: Option<&str> = None;

const FORK_BREAKS: &str = "forked chats restart from the database recap, without the tool results";

const CRITICAL_FLAGS: [FlagWindow; 5] = [
    FlagWindow { flag: "--permission-prompt-tool", introduced_in: Some("2.0.0"), removed_in: None, breaks: "ogni tool MCP e ogni scrittura fuori dalla cwd, in silenzio" },
    FlagWindow { flag: "--include-partial-messages", introduced_in: Some("2.0.0"), removed_in: None, breaks: "i tool restano invisibili finché il modello non ha finito di scriverne l'input" },
    FlagWindow { flag: "--setting-sources", introduced_in: Some("2.0.0"), removed_in: None, breaks: "le impostazioni utente/progetto non entrano nella sessione" },
    FlagWindow { flag: "--fork-session", introduced_in: None, removed_in: None, breaks: FORK_BREAKS },
    FlagWindow { flag: "--resume-session-at", introduced_in: None, removed_in: None, breaks: FORK_BREAKS },
];

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeCliCompat {
    pub version: Option<String>,
    pub below_minimum: bool,
    pub missing_flags: Vec<&'static str>,
    pub reason: Option<String>,
}

static SEMVER: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"([0-9]+)\.([0-9]+)(?:\.([0-9]+))?").ok());

fn parse_semver(raw: Option<&str>) -> Option<[f64; 3]> {
    let found = SEMVER.as_ref()?.captures(raw?)?;
    let part = |i| found.get(i).map_or(Some(0.0), |m| m.as_str().parse::<f64>().ok());
    Some([part(1)?, part(2)?, part(3)?])
}

pub fn check_claude_cli_compat(version: Option<&str>) -> ClaudeCliCompat {
    let Some(parsed) = parse_semver(version) else {
        return ClaudeCliCompat { version: None, below_minimum: false, missing_flags: Vec::new(), reason: None };
    };
    let normalized = parsed.map(number).join(".");
    let below_minimum = parse_semver(Some(MIN_SUPPORTED_CLI)).is_some_and(|min| parsed < min);

    let mut missing_flags = Vec::new();
    let mut notes: Vec<String> = Vec::new();
    for f in &CRITICAL_FLAGS {
        if let Some(introduced) = parse_semver(f.introduced_in).filter(|v| parsed < *v).and(f.introduced_in) {
            missing_flags.push(f.flag);
            notes.push(format!("{} arriva dalla {introduced}. Senza: {}", f.flag, f.breaks));
            continue;
        }
        if let Some(removed) = parse_semver(f.removed_in).filter(|v| parsed >= *v).and(f.removed_in) {
            missing_flags.push(f.flag);
            notes.push(format!("{} è stata tolta nella {removed}. Senza: {}", f.flag, f.breaks));
        }
    }

    if let Some(bare) = BARE_DEFAULT_IN.filter(|v| parse_semver(Some(v)).is_some_and(|b| parsed >= b)) {
        notes.push(format!(
            "dalla {bare} `--print` implica `--bare`, che legge SOLO ANTHROPIC_API_KEY o apiKeyHelper: l'abbonamento non viene piu' letto e i turni della chat si pagano a listino"
        ));
    }

    if below_minimum && notes.is_empty() {
        notes.push(format!("CLI {normalized} è sotto il minimo verificato ({MIN_SUPPORTED_CLI}): provo lo stesso"));
    } else if below_minimum {
        notes.insert(0, format!("CLI {normalized} è sotto il minimo verificato ({MIN_SUPPORTED_CLI})"));
    }

    let reason = (!notes.is_empty()).then(|| notes.join("; "));
    ClaudeCliCompat { version: Some(normalized), below_minimum, missing_flags, reason }
}
