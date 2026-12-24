//! `shared/free-models.ts`: which card may run on a free model, and when the
//! quality gate sends it back to a paid one.

use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Number, Value};
use unicode_normalization::UnicodeNormalization;

use crate::shared::types::{js_trim, wire_enum};

/// Id of the free-router endpoint in Settings.
pub const FREE_ENDPOINT_ID: &str = "free-router";
/// The runtime that runs a free card.
pub const FREE_RUNTIME: &str = "jcode";
pub const FREE_MODELS: [&str; 2] = ["free-auto", "free-auto:nim-nemotron-ultra"];
pub const DEFAULT_FREE_MODEL: &str = FREE_MODELS[0];
/// "Auto, but free on mechanical cards".
pub const FREE_AUTO_SELECTION: &str = "free:auto";
pub const FREE_GATE_MAX_REJECTIONS: u32 = 2;
pub const FREE_GATE_REJECT_MARK: &str = "**Cancello gratuiti: bocciata.**";
pub const FREE_GATE_FALLBACK_MARK: &str = "**Cancello gratuiti: torna a un modello a pagamento.**";

pub fn is_free_model_id(model: Option<&str>) -> bool {
    model.is_some_and(|m| m == "free-auto" || m.starts_with("free-auto:") || m.starts_with("free-"))
}

/// True when a stored task or board model value names a free model.
pub fn is_free_task_model(value: Option<&str>) -> bool {
    let v = value.map_or("", js_trim);
    if v.is_empty() || v == FREE_AUTO_SELECTION {
        return false;
    }
    let model = v.strip_prefix(FREE_RUNTIME).and_then(|rest| rest.strip_prefix(':')).unwrap_or(v);
    is_free_model_id(Some(model))
}

pub fn is_free_auto_selection(value: Option<&str>) -> bool {
    value.map(js_trim) == Some(FREE_AUTO_SELECTION)
}

/// `\b` and `\w` of a JavaScript regex without the `u` flag are ASCII, and its
/// `i` flag folds no ASCII letter onto a non-ASCII one.
fn words(pattern: &str) -> Regex {
    let ascii = pattern.replace(r"\b", r"(?-u:\b)").replace(r"\w", "[A-Za-z0-9_]");
    Regex::new(&format!("(?i-u){ascii}")).expect("a constant pattern")
}

/// Boards whose cards carry real people's data or private notes. Bun also has
/// its owner's first name written in the pattern; no person is named here, so
/// the caller passes the install's owner names (setting `ownerNames`).
static PRIVATE_BOARD: LazyLock<Regex> = LazyLock::new(|| words("(^|[-_/])(jarvis|private|privat[oa])([-_/]|$)"));

fn named_after(value: &str, owner_names: &[String]) -> bool {
    value.split(['-', '_', '/']).any(|part| owner_names.iter().any(|name| !name.is_empty() && name.eq_ignore_ascii_case(part)))
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct FreeBoard {
    pub id: String,
    pub slug: Option<String>,
    pub path: Option<String>,
    pub incognito: Option<bool>,
}

pub fn is_private_board(board: &FreeBoard, owner_names: &[String]) -> bool {
    board.incognito == Some(true)
        || [Some(board.id.as_str()), board.slug.as_deref(), board.path.as_deref()]
            .into_iter()
            .flatten()
            .any(|v| PRIVATE_BOARD.is_match(v) || named_after(v, owner_names))
}

/// Never free, whatever the board says.
static FORBIDDEN: LazyLock<[(Regex, &'static str); 4]> = LazyLock::new(|| {
    [
        (words(r"\b(sicurezza|security|vulnerabilit\w*|cve|secret[si]?|segret[oi]|credenzial\w*|password|token di accesso|oauth|permess[oi] di accesso|auth\w*)\b"), "sicurezza"),
        (words(r"\b(merge|unione|unir[ea]|land(ing)?|atterr\w*|rebase)\b"), "unione"),
        (words(r"\b(migrazion\w*|migration[s]?|migrare|schema del db|alter table|backfill)\b"), "migrazione di dati"),
        (words(r"\b(dati (personali|dei clienti|di persone)|clienti? ver[oi]|gdpr|codice fiscale|buste? paga|iban|anagrafic\w*|persone vere|pii)\b"), "dati di persone vere"),
    ]
});

/// What makes a card mechanical. One match is enough.
static MECHANICAL: LazyLock<[(Regex, &'static str); 6]> = LazyLock::new(|| {
    [
        (words(r"\b(tradu\w*|translat\w*|traduzion\w*|i18n|l10n|lingue|locali[sz]\w*)\b"), "traduzione"),
        (words(r"\b(sweep|censiment\w*|elenc[ao] (tutti|i)|trova tutti|call site|rinomin\w*|rename)\b"), "sweep"),
        (words(r"\b(documentazion\w*|docs?|readme|commenti|jsdoc|changelog)\b"), "documentazione"),
        (words(r"\b(scriv\w* (i |dei )?test|test da scrivere|aggiung\w* (i |dei )?test|copertura|coverage|write tests?)\b"), "test da scrivere"),
        // `[aà]` with `i` also takes the capital.
        (words(r"\b(refactor\w*|estra[ir]\w* (in|una)|dedup\w*|pulizia del codice)\b(?s:(?u:.))*\b(test (gi(?u:[aàÀ]) )?verdi|green tests?|con i test)\b"), "refactor con test verdi"),
        (words(r"\b(typo|refuso|refusi|lint|formattazion\w*)\b"), "ritocco meccanico"),
    ]
});

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreeRouteInput {
    pub board: FreeBoard,
    pub text: String,
    pub description: Option<String>,
    /// Rejections already recorded in the thread by the free gate.
    pub gate_rejections: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FreeRouteVerdict {
    pub free: bool,
    pub reason: String,
}

/// May this card run on a free model?
pub fn free_route_verdict(input: &FreeRouteInput, owner_names: &[String]) -> FreeRouteVerdict {
    let verdict = |free, reason: &str| FreeRouteVerdict { free, reason: reason.to_string() };
    if is_private_board(&input.board, owner_names) {
        return verdict(false, "board privata: i gratuiti possono addestrare sui prompt");
    }
    let rejections = input.gate_rejections.unwrap_or(0.0);
    if rejections >= f64::from(FREE_GATE_MAX_REJECTIONS) {
        return verdict(false, &format!("il cancello ha bocciato {} volte", topics_server_core::js::number(rejections)));
    }
    let body = format!("{}\n{}", input.text, input.description.as_deref().unwrap_or(""));
    if let Some((_, label)) = FORBIDDEN.iter().find(|(re, _)| re.is_match(&body)) {
        return verdict(false, label);
    }
    // Mechanical is read on the title alone.
    match MECHANICAL.iter().find(|(re, _)| re.is_match(&input.text)) {
        Some((_, label)) => verdict(true, label),
        None => verdict(false, "non è una card meccanica"),
    }
}

/// The verdict the dispatcher asks for. With no owner name a private board named
/// after the owner cannot be told from any other, so no board goes free.
pub fn free_route_for_install(input: &FreeRouteInput, owner_names: &[String]) -> FreeRouteVerdict {
    if owner_names.iter().all(|name| name.is_empty()) {
        let reason = "nessun nome del proprietario nelle impostazioni: le board private non si distinguono"; // allow-italian: thread note, Italian like every service comment
        return FreeRouteVerdict { free: false, reason: reason.to_string() };
    }
    free_route_verdict(input, owner_names)
}

/// Rejections recorded in a thread, by the comment mark.
pub fn count_free_gate_rejections<'a>(contents: impl IntoIterator<Item = Option<&'a str>>) -> usize {
    contents.into_iter().filter(|c| c.unwrap_or("").starts_with(FREE_GATE_REJECT_MARK)).count()
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct FreeVerifier {
    pub approve: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreeGateArgs {
    pub checks_ok: bool,
    pub verifier: Option<FreeVerifier>,
    pub prior_rejections: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FreeGateOutcome {
    pub pass: bool,
    pub comments: Vec<String>,
    /// `Some(None)` is Bun's `null`: the card goes back to Auto.
    #[serde(rename = "fallbackModel", skip_serializing_if = "Option::is_none")]
    pub fallback_model: Option<Option<String>>,
}

/// The gate on a delivery made by a free model.
pub fn free_gate_outcome(args: &FreeGateArgs) -> FreeGateOutcome {
    let outcome = |pass, comments| FreeGateOutcome { pass, comments, fallback_model: None };
    if !args.checks_ok {
        return outcome(false, vec![]);
    }
    if args.verifier.as_ref().is_some_and(|v| v.approve) {
        return outcome(true, vec![]);
    }
    let reason = args
        .verifier
        .as_ref()
        .and_then(|v| v.reason.as_deref())
        .map(js_trim)
        .filter(|r| !r.is_empty())
        .unwrap_or("il verifier a pagamento non ha risposto: senza la sua lettura non si chiude");
    let rejections = args.prior_rejections + 1.0;
    let mut comments =
        vec![format!("{FREE_GATE_REJECT_MARK} ({}/{FREE_GATE_MAX_REJECTIONS}) {reason}", topics_server_core::js::number(rejections))];
    if rejections >= f64::from(FREE_GATE_MAX_REJECTIONS) {
        comments.push(format!("{FREE_GATE_FALLBACK_MARK} Due bocciature sul diff del modello gratuito. Ultimo motivo: {reason}"));
        return FreeGateOutcome { pass: false, comments, fallback_model: Some(None) };
    }
    outcome(false, comments)
}

wire_enum! {
    CapUnit {
        Tokens = "tokens",
        Requests = "requests",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct FreeUsageCap {
    pub unit: CapUnit,
    pub limit: f64,
    pub period: String,
}

/// One channel of free-router's `GET /v1/usage`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FreeUsageChannel {
    pub id: String,
    pub requests: Number,
    pub tokens: Number,
    pub estimated: Number,
    pub cap: Option<FreeUsageCap>,
    pub remaining: Option<Number>,
    pub benched: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FreeUsageReport {
    pub day: String,
    pub total_tokens: Number,
    pub channels: Vec<FreeUsageChannel>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FreeUsageRows {
    #[serde(rename = "usedTokens")]
    pub used_tokens: Number,
    pub rows: Vec<FreeUsageChannel>,
}

/// `a.localeCompare(b)` for channel ids, which are ASCII: punctuation, digits,
/// letters (ICU root order), lower case first on a tie. Accents weigh after the
/// base letters.
fn locale_compare(a: &str, b: &str) -> std::cmp::Ordering {
    const PUNCT: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    let weight = |c: char| {
        if c.is_ascii_digit() {
            0x1000 + u32::from(c)
        } else if let Some(at) = PUNCT.find(c) {
            0x100 + at as u32
        } else if c.is_whitespace() {
            u32::from(c) & 0xff
        } else {
            0x0100_0000 + u32::from(c.to_lowercase().next().unwrap_or(c))
        }
    };
    let accent = |c: &char| ('\u{300}'..='\u{36f}').contains(c);
    let key = |s: &str| {
        let base: Vec<u32> = s.nfd().filter(|c| !accent(c)).map(weight).collect();
        let marks: Vec<char> = s.nfd().filter(accent).collect();
        (base, marks, s.chars().map(char::is_uppercase).collect::<Vec<_>>())
    };
    key(a).cmp(&key(b))
}

/// Today's free tokens, and the channels worth a line, busiest first.
pub fn free_usage_rows(report: Option<FreeUsageReport>) -> FreeUsageRows {
    let Some(report) = report else { return FreeUsageRows { used_tokens: Number::from(0), rows: vec![] } };
    let value = |n: &Number| n.as_f64().unwrap_or(0.0);
    let mut rows: Vec<_> = report.channels.into_iter().filter(|c| value(&c.requests) > 0.0 || c.cap.is_some()).collect();
    rows.sort_by(|a, b| value(&b.tokens).total_cmp(&value(&a.tokens)).then_with(|| locale_compare(&a.id, &b.id)));
    FreeUsageRows { used_tokens: report.total_tokens, rows }
}

#[cfg(test)]
mod owner_name_tests {
    use super::*;

    #[test]
    fn no_owner_name_frees_no_board_and_a_board_named_after_the_owner_stays_private() {
        let input = |id: &str| FreeRouteInput {
            board: FreeBoard { id: id.into(), ..Default::default() },
            text: "rename a label".into(),
            description: None,
            gate_rejections: None,
        };
        assert!(!free_route_for_install(&input("shop"), &[]).free);
        assert!(!free_route_for_install(&input("ada-notes"), &["Ada".into()]).free);
        assert_eq!(free_route_for_install(&input("shop"), &["Ada".into()]), free_route_verdict(&input("shop"), &["Ada".into()]));
    }
}
