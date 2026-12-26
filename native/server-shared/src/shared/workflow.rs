//! `shared/workflow.ts`: the columns of a board and the rules beside them. The
//! text form of the person paths and the column a card is drawn in stay in the
//! client, their only reader.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::ports::{js_text, BoardText};
use crate::shared::ask_class::{ask_class_needs_person, parse_ask_class};
use crate::shared::comment_author::{comment_author_label, CommentAuthorKind};

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowColumn {
    pub id: String,
    pub label: String,
    pub base: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub explicit_only: bool,
}

pub const GLOBAL_WORKFLOW_SCOPE: &str = "*";
pub const STAGE_CI: &str = "ci";

pub fn status_column_label(status: &str) -> Option<&'static str> {
    match status {
        "backlog" => Some("Backlog"),
        "todo" => Some("Todo"),
        "in_progress" => Some("In Progress"),
        "review" => Some("Review"),
        "done" => Some("Done"),
        _ => None,
    }
}

fn plain(status: &str) -> WorkflowColumn {
    WorkflowColumn { id: status.into(), label: status_column_label(status).unwrap_or_default().into(), base: status.into(), explicit_only: false }
}

/// `WORKFLOW_COLUMNS`, from the board's statuses.
pub fn workflow_columns(board: &dyn BoardText) -> Vec<WorkflowColumn> {
    let mut columns: Vec<_> = board.task_statuses().iter().filter(|s| *s != "done").map(|s| plain(s)).collect();
    columns.push(WorkflowColumn { id: STAGE_CI.into(), label: "CI".into(), base: "review".into(), explicit_only: true });
    columns.push(plain("done"));
    columns
}

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PersonPath {
    pub pattern: String,
    pub why: String,
}

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
pub struct ReviewerModels {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CiPhaseMode {
    Before,
    After,
    Off,
}

pub const CI_PHASE_MODES: [CiPhaseMode; 3] = [CiPhaseMode::Before, CiPhaseMode::After, CiPhaseMode::Off];
pub const DEFAULT_CI_PHASE: CiPhaseMode = CiPhaseMode::Before;
pub const MIN_SCHEDULED_REVIEW_MINUTES: f64 = 10.0;
pub const MAX_SCHEDULED_REVIEW_MINUTES: f64 = 1440.0;
pub const MAX_PERSON_PATHS: usize = 200;
pub const MAX_REVIEWER_COVERS: usize = 20;
pub const ALWAYS_PERSON_CLASSES: [&str; 3] = ["money", "people", "ci"];

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRules {
    pub ci_phase: CiPhaseMode,
    pub person_paths: Vec<Value>,
    pub scheduled_review_minutes: f64,
    pub reviewer_models: ReviewerModels,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub reviewer_covers: Vec<String>,
}

fn is_model_id(text: &str) -> bool {
    (1..=80).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:/-".contains(&b))
}

pub fn parse_reviewer_models(value: &Value) -> Option<ReviewerModels> {
    let object = value.as_object()?;
    let mut out = ReviewerModels::default();
    for (key, slot) in [("primary", &mut out.primary), ("fallback", &mut out.fallback)] {
        match object.get(key) {
            None | Some(Value::Null) => {}
            Some(Value::String(m)) if m.is_empty() => {}
            Some(Value::String(m)) if is_model_id(m) => *slot = Some(m.clone()),
            Some(_) => return None,
        }
    }
    Some(out)
}

pub fn parse_ci_phase(value: &Value) -> Option<CiPhaseMode> {
    match value {
        Value::Bool(true) => Some(CiPhaseMode::Before),
        Value::Bool(false) => Some(CiPhaseMode::Off),
        Value::String(s) => match s.as_str() {
            "before" => Some(CiPhaseMode::Before),
            "after" => Some(CiPhaseMode::After),
            "off" => Some(CiPhaseMode::Off),
            _ => None,
        },
        _ => None,
    }
}

pub fn parse_scheduled_review_minutes(value: &Value) -> Option<f64> {
    let v = value.as_f64().filter(|v| v.fract() == 0.0)?;
    (v == 0.0 || (MIN_SCHEDULED_REVIEW_MINUTES..=MAX_SCHEDULED_REVIEW_MINUTES).contains(&v)).then_some(v)
}

pub fn parse_reviewer_covers(value: &Value) -> Option<Vec<String>> {
    let list = value.as_array().filter(|a| a.len() <= MAX_REVIEWER_COVERS)?;
    let mut out: Vec<String> = Vec::new();
    for x in list {
        let c = js_text::trim(x.as_str()?).to_lowercase();
        let mut bytes = c.bytes();
        let word = c.len() <= 30
            && bytes.next().is_some_and(|b| b.is_ascii_lowercase())
            && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-');
        if !word {
            return None;
        }
        if !out.contains(&c) {
            out.push(c);
        }
    }
    Some(out)
}

pub fn effective_reviewer_covers(covers: &[String]) -> Vec<String> {
    covers.iter().filter(|c| !ALWAYS_PERSON_CLASSES.contains(&c.as_str())).cloned().collect()
}

/// A scope's row is the stored JSON object; an absent one is `Null`.
pub fn resolve_workflow_rules(project: &Value, global: &Value) -> WorkflowRules {
    let ci_phase = parse_ci_phase(&project["ciPhase"]).or_else(|| parse_ci_phase(&global["ciPhase"])).unwrap_or(DEFAULT_CI_PHASE);
    let minutes = parse_scheduled_review_minutes(&project["scheduledReviewMinutes"])
        .or_else(|| parse_scheduled_review_minutes(&global["scheduledReviewMinutes"]))
        .unwrap_or(0.0);
    let mut models = parse_reviewer_models(&global["reviewerModels"]).unwrap_or_default();
    let own = parse_reviewer_models(&project["reviewerModels"]).unwrap_or_default();
    models.primary = own.primary.or(models.primary);
    models.fallback = own.fallback.or(models.fallback);
    let covers = parse_reviewer_covers(&project["reviewerCovers"]).or_else(|| parse_reviewer_covers(&global["reviewerCovers"])).unwrap_or_default();
    let paths = [global, project].iter().filter_map(|row| row["personPaths"].as_array()).flatten().cloned().collect();
    WorkflowRules { ci_phase, person_paths: paths, scheduled_review_minutes: minutes, reviewer_models: models, reviewer_covers: covers }
}

pub fn parse_person_paths(value: &Value) -> Option<Vec<PersonPath>> {
    let list = value.as_array().filter(|a| a.len() <= MAX_PERSON_PATHS)?;
    let empty = Map::new();
    list.iter()
        .map(|x| {
            let object = x.as_object().unwrap_or(&empty);
            let text = |key: &str| js_text::trim(object.get(key).and_then(Value::as_str).unwrap_or("")).to_string();
            let (pattern, why) = (text("pattern"), text("why"));
            if pattern.is_empty() || js_text::len(&pattern) > 300 || js_text::len(&why) > 80 {
                return None;
            }
            Some(PersonPath { pattern, why: if why.is_empty() { "this board".into() } else { why } })
        })
        .collect()
}

/// A card in review waits on a person, unless the integration queue has it.
pub fn awaits_human(status: &str, stage: Option<&str>) -> bool {
    status == "review" && stage != Some(STAGE_CI)
}

pub fn awaits_human_sql(has_stage: bool, alias: &str) -> String {
    let c = if alias.is_empty() { String::new() } else { format!("{alias}.") };
    if has_stage {
        format!("({c}status = 'review' AND ({c}stage IS NULL OR {c}stage <> '{STAGE_CI}'))")
    } else {
        format!("{c}status = 'review'")
    }
}

#[derive(Clone, Debug, Default, serde::Deserialize)]
pub struct ThreadComment {
    #[serde(default)]
    pub author: Option<String>,
    pub content: String,
    #[serde(default)]
    pub kind: Option<String>,
}

/// The question an agent left as the thread's last word.
pub fn agent_ask_in_thread(board: &dyn BoardText, comments: &[ThreadComment]) -> Option<String> {
    for c in comments.iter().rev() {
        if !board.is_thread_speech(c.kind.as_deref()) {
            continue;
        }
        let who = comment_author_label(c.author.as_deref()).kind;
        if matches!(who, CommentAuthorKind::System | CommentAuthorKind::Dispatcher | CommentAuthorKind::Verifier) {
            continue;
        }
        if who != CommentAuthorKind::Agent {
            return None;
        }
        let (question, options) = board.parse_question_block(&c.content)?;
        let asks = board.question_asks_human(&options) && !is_approval_only(board, Some(&question), &options);
        return asks.then_some(question);
    }
    None
}

const APPROVAL_WORDS: &str = "ok okay va bene vanno cosi così posso landare landa landala landarla su main a ci verde consigliata consigliato recommended rispondi oppure o dimmi dimmelo cosa cambiare approvi approva approvo procedo procedere ti tutto il la lo";

/// Every word of the text is an approval word.
pub fn asks_only_approval(board: &dyn BoardText, text: &str) -> bool {
    let allowed = board.normalize_action_label(APPROVAL_WORDS);
    let allowed: Vec<&str> = allowed.split(' ').collect();
    let normal = board.normalize_action_label(text);
    let mut words = normal.split(' ').filter(|w| !w.is_empty()).peekable();
    words.peek().is_some() && words.all(|w| allowed.contains(&w))
}

/// The words of a question only a person can answer.
static PERSON_OWNED: LazyLock<Option<Regex>> = LazyLock::new(|| {
    let w = "[0-9a-z_]*";
    let words = [
        format!("guard{w}"), "vedere".into(), "vedi".into(), "testo".into(), "testi".into(), "screenshot".into(), "foto".into(),
        format!("grafic{w}"), "design".into(), "copy".into(), "wording".into(), "look".into(), "ui".into(), "ux".into(),
        "spes[ae]".into(), format!("cost{w}"), format!("pagament{w}"), "a pagamento".into(), "budget".into(), format!("abbonament{w}"),
        format!("fattur{w}"), "paid".into(), "billing".into(), "spend".into(), format!("pubblic{w}"), "publish".into(), "public".into(),
        format!("annunci{w}"), "release".into(), "clienti?".into(), "customers?".into(), "person[ae]".into(), "persone".into(),
        "utent[ei]".into(), format!("dati (reali|veri|vero|di person{w})"), "real people".into(), format!("irreversibil{w}"),
        "irreversible".into(), "non si annulla".into(), format!("non reversibil{w}"), "decisione di".into(), "decision of".into(),
        "decide (lui|lei)".into(),
    ];
    Regex::new(&words.map(|w| format!(r"(?-u:\b){w}(?-u:\b)")).join("|")).ok()
});

pub fn ask_needs_person(board: &dyn BoardText, text: &str, ask_class: Option<&str>) -> bool {
    let t = js_text::trim(text);
    if t.is_empty() {
        return false;
    }
    let class = ask_class.and_then(|raw| parse_ask_class(&Value::from(raw)));
    if let Some(by_class) = class.and_then(ask_class_needs_person) {
        return by_class;
    }
    // The `i` flag without `u` folds ASCII letters only.
    !asks_only_approval(board, t) && PERSON_OWNED.as_ref().is_some_and(|r| r.is_match(&t.to_ascii_lowercase()))
}

/// Every sentence ending in "?" is approval words only.
fn questions_only_approval(board: &dyn BoardText, text: &str) -> bool {
    let mut pieces: Vec<&str> = text.split_inclusive(['.', '?', '!', '\n']).collect();
    pieces.retain(|p| p.ends_with('?'));
    pieces.iter().all(|p| asks_only_approval(board, p))
}

pub fn is_approval_only(board: &dyn BoardText, question: Option<&str>, options: &[String]) -> bool {
    let question = question.unwrap_or("");
    if options.is_empty() {
        return asks_only_approval(board, question);
    }
    if !questions_only_approval(board, question) {
        return false;
    }
    let land = board.normalize_action_label(board.land_action_label());
    let send_back = board.normalize_action_label(board.plan_revise_label());
    options.iter().all(|o| {
        let n = board.normalize_action_label(o);
        n == send_back || ((n.starts_with(&land) || n.contains("cosa cambiare")) && asks_only_approval(board, o))
    })
}
