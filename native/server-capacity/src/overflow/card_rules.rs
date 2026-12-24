//! Whether a card may leave this machine, read from its marks and its words
//! (`server/services/dispatch-overflow.ts`).

use std::sync::LazyLock;

use regex::Regex;
use serde::Deserialize;

use super::machines::OverflowMachine;
use super::text::{filled, is_space, trim, units, widened};
use super::Overflow;
use crate::js_compat::{fixed, SPACE};

/// The idempotency key of a node's mirror card: it already runs where its origin sent it.
const MIRROR_KEY_PREFIX: &str = "node-run:";

/// The fields of a card these rules read; the caller fills what its row has.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OverflowCard {
    pub machine_id: Option<String>,
    pub stay_local: Option<bool>,
    pub delegated: Option<bool>,
    /// A registry agent's card runs in that agent's workspace on this machine (SCHED-14).
    pub agent_id: Option<String>,
    pub claude_task_id: Option<String>,
    pub delivery_uncommitted_files: Option<f64>,
    pub prior_uncommitted_files: Option<f64>,
    pub plan_first: Option<bool>,
    pub text: Option<String>,
    pub description: Option<String>,
    pub bar: Option<String>,
    /// A declared list, even empty, replaces the text rule (MACHINE-20).
    pub requires: Option<Vec<String>>,
}

impl OverflowCard {
    fn words(&self) -> String {
        format!("{}\n{}", self.text.as_deref().unwrap_or(""), self.description.as_deref().unwrap_or(""))
    }

    fn words_and_bar(&self) -> String {
        format!("{}\n{}", self.words(), self.bar.as_deref().unwrap_or(""))
    }
}

/// The two switches of the board.
#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OverflowBoard {
    pub dispatch_overflow: Option<bool>,
    pub dispatch_stay_local: Option<bool>,
}

/// The card's own project folder: a path inside it is on every node too.
#[derive(Debug, Clone, Copy, Default)]
pub struct RepoPlace<'a> {
    pub root: Option<&'a str>,
    pub home: Option<&'a str>,
}

/// `mac-bridge.ts#bridgeCovers`, when the bridge is on.
pub type BridgeCovers<'a> = &'a dyn Fn(&OverflowCard) -> bool;

/// A pattern written for JavaScript: ASCII letters fold and bound words, `\s`
/// and the negated classes read whole characters.
fn pattern(source: &str) -> String {
    source.replace(r"\s", &format!("(?u:[{SPACE}])")).replace(r"[^\n]", r"(?u:[^\n])")
}

/// Files only this Mac has: the home folder, launchd, the message channels store.
static MAC_ONLY_PATH: LazyLock<Regex> = LazyLock::new(|| {
    fixed(&format!(
        r#"(?-u)(^|(?u:[{SPACE}`'"(]))(~/|/Users/)|\bLaunchAgents\b|\blaunchd\b|\blaunchctl\b|\bchannels\.sqlite\b|\bjarvis-channels\b|\bcom\.jarvis\.|\breliability\.py\b"#
    ))
});

/// A card that says in its own words it needs macOS.
static MAC_ONLY_DECLARED: LazyLock<Regex> = LazyLock::new(|| {
    let parts = [
        r"\b(?:serve|servono|richiede|richiedono|necessita)\s+(?:di\s+)?(?:macOS|(?:il\s+|un\s+)?Mac\b)", // allow-italian: the words a card is written with
        r"\b(?:solo|soltanto|esclusivamente)\s+(?:su|con|per)\s+(?:macOS|(?:il\s+|un\s+)?Mac\b)", // allow-italian: the words a card is written with
        r"\b(?:giro|prova|verifica|test|run|round)\s+(?:su|sul|on(?:\s+the)?)\s+(?:macOS|Mac\b)", // allow-italian: the words a card is written with
        r"\b(?:needs?|requires?)\s+(?:macOS|(?:a\s+|the\s+)?Mac\b)",
        r"\b(?:macOS|Mac)[- ]only\b",
        r"\bonly\s+(?:on|for|with)\s+(?:macOS|(?:a\s+|the\s+)?Mac\b)",
        r"\b(?:xcodebuild|xcrun|osascript|simctl)\b",
    ];
    fixed(&format!("(?i-u){}", pattern(&parts.join("|"))))
});

/// Words that say a card talks to GitHub through `gh` or reads CI runs from it.
static GH_TEXT: LazyLock<Regex> = LazyLock::new(|| {
    fixed(r"(?i-u)(^|(?u-i:[^0-9A-Za-z_-]))gh (auth|run|pr|api|issue|workflow|release)\b|ci-queue-report|github actions")
});

/// A card whose own text asks for a visual proof: a node has no browser to take it.
static VISUAL_PROOF_TEXT: LazyLock<Regex> = LazyLock::new(|| {
    let image_word = r"\b(?:screen ?shots?|screens?|photos?|pictures?|images?|visual(?:ly)?|visiv[aeio]|videos?|captures?|cattur[ae]|side[- ]by[- ]side|affianc(?:a|are|at[aeio])|foto|immagin[ei]|schermat[ae]|(?:375|390|1440)(?:px)?)\b"; // allow-italian: the words a card is written with
    let before_after = r"\b(?:prima\s*(?:/|e)\s*(?:il\s+)?dopo|before\s*(?:/|and)\s*after)\b"; // allow-italian: the words a card is written with
    let near = r"[^\n]{0,40}?";
    let parts = [
        r"\bscreen ?shots?\b|visual[- ]proof|prova visiva".to_string(), // allow-italian: the words a card is written with
        format!("{image_word}{near}{before_after}"),
        format!("{before_after}{near}{image_word}"),
        r"\b(?:a|at)\s+1440\b(?u:[^\n\r\x{2028}\x{2029}]){0,20}\b375\b".to_string(),
        r"\b(?:foto|immagini|screens?)\s+(?:prima|before)\b".to_string(), // allow-italian: the words a card is written with
    ];
    fixed(&format!("(?i-u){}", pattern(&parts.join("|"))))
});

fn asks_visual_proof(text: &str) -> bool {
    VISUAL_PROOF_TEXT.is_match(&widened(text))
}

/// Takes out every path under `root` that ends at a separator, a quote or a stop.
fn without_repo_paths(text: &str, root: &str) -> String {
    let ends = |c: char| is_space(c) || matches!(c, '`' | '\'' | '"' | ')');
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(root) {
        let after = &rest[at + root.len()..];
        if after.chars().next().is_none_or(|c| ends(c) || matches!(c, '/' | ',' | '.' | ':' | ';')) {
            out.push_str(&rest[..at]);
            out.push(' ');
            rest = &after[after.find(ends).unwrap_or(after.len())..];
        } else {
            let next = at + rest[at..].chars().next().map_or(1, char::len_utf8);
            out.push_str(&rest[..next]);
            rest = &rest[next..];
        }
    }
    out + rest
}

/// What a card needs from a machine: its declared list, or `tool:gh` when its
/// words call for it. A visual proof adds `tool:browser` even to a declared list.
pub fn effective_requires(card: &OverflowCard) -> Option<Vec<String>> {
    let all = card.words_and_bar();
    let base = card.requires.clone().or_else(|| GH_TEXT.is_match(&all).then(|| vec!["tool:gh".to_string()]));
    let browser = "tool:browser".to_string();
    if !asks_visual_proof(&all) || base.as_ref().is_some_and(|b| b.contains(&browser)) {
        return base;
    }
    let mut out = base.unwrap_or_default();
    out.push(browser);
    Some(out)
}

impl Overflow<'_> {
    /// What the text rule matched, or nothing. A path inside the card's own repo never counts.
    pub fn mac_only_match(&self, card: &OverflowCard, repo: RepoPlace<'_>) -> Option<String> {
        let mut text = card.words();
        if let Some(root) = filled(repo.root.map(|r| r.trim_end_matches('/'))) {
            text = without_repo_paths(&text, root);
            let home = filled(repo.home.map(|h| h.trim_end_matches('/')));
            if let Some(inside) = home.and_then(|h| root.strip_prefix(h)).filter(|inside| inside.starts_with('/')) {
                text = without_repo_paths(&text, &format!("~{inside}"));
            }
        }
        let Some(found) = MAC_ONLY_PATH.captures(&text) else {
            return match MAC_ONLY_DECLARED.find(&text) {
                Some(declared) => Some(declared.as_str().to_string()),
                // Another card's attachments live in this machine's media folder.
                None => self.attachments.cited_card_attachments(&text),
            };
        };
        let whole = found.get(0)?;
        let cited = &text[whole.start() + found.get(1).map_or(0, |lead| lead.len())..];
        let first = cited.split(|c| is_space(c) || matches!(c, '`' | '\'' | '"' | ')')).next();
        Some(filled(first).unwrap_or(trim(whole.as_str())).to_string())
    }

    pub fn names_mac_only_paths(&self, card: &OverflowCard, repo: RepoPlace<'_>) -> bool {
        self.mac_only_match(card, repo).is_some()
    }

    /// Such a card leaves only through the bridge, so only to the cloud.
    pub fn needs_mac_bridge(&self, card: &OverflowCard, repo: RepoPlace<'_>) -> bool {
        let visual = asks_visual_proof(&card.words_and_bar());
        match &card.requires {
            // A declared list replaces the path rule, not the visual proof.
            Some(declared) => visual && !declared.iter().any(|r| r == "tool:browser"),
            None => visual || self.names_mac_only_paths(card, repo),
        }
    }

    /// Whether a card may leave this machine at all, before any clock. A
    /// delegated, mirror, plan-first or uncommitted card is bound to it.
    pub fn eligible(&self, card: &OverflowCard, board: OverflowBoard, local_machine_id: Option<&str>, repo: RepoPlace<'_>, bridge: Option<BridgeCovers<'_>>) -> bool {
        let yes = |flag: Option<bool>| flag == Some(true);
        if board.dispatch_overflow == Some(false) || yes(board.dispatch_stay_local) {
            return false;
        }
        if yes(card.stay_local) || yes(card.delegated) || yes(card.plan_first) || filled(card.agent_id.as_deref()).is_some() {
            return false;
        }
        if self.needs_mac_bridge(card, repo) && !bridge.is_some_and(|covers| covers(card)) {
            return false;
        }
        if card.claude_task_id.as_deref().is_some_and(|key| key.starts_with(MIRROR_KEY_PREFIX)) {
            return false;
        }
        if card.delivery_uncommitted_files.unwrap_or(0.0) > 0.0 || card.prior_uncommitted_files.unwrap_or(0.0) > 0.0 {
            return false;
        }
        card.machine_id.is_none() || card.machine_id.as_deref() == local_machine_id
    }

    /// Why a card pinned to a mute machine must stay there, or nothing when it may move.
    pub fn pin_bound_reason(&self, card: &OverflowCard, pinned_name: &str, others: &[OverflowMachine]) -> Option<String> {
        if card.stay_local == Some(true) {
            return Some("è segnata «solo questo Mac»".into()); // allow-italian: text a person reads
        }
        if let Some(requires) = card.requires.as_deref().filter(|r| !r.is_empty()) {
            if !others.iter().any(|m| self.fits_requires(m, Some(requires))) {
                return Some(format!("chiede {} e solo quella macchina lo ha", requires.join(", "))); // allow-italian: text a person reads
            }
        }
        let name = trim(pinned_name).to_lowercase();
        if units(&name) >= 3 && card.words().to_lowercase().contains(&name) {
            return Some(format!("il suo testo nomina {pinned_name}")); // allow-italian: text a person reads
        }
        None
    }
}
