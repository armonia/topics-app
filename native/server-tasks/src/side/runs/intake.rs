//! "Where does this text go?" (`server/services/task-intake.ts`): a lexical
//! proposal, never an attribution.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IntakeCandidate {
    pub id: String,
    pub text: String,
    pub description: Option<String>,
    pub status: String,
    /// ISO: on equal score the card touched last wins.
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProposeLinkInput {
    pub text: String,
    pub description: Option<String>,
    pub candidates: Vec<IntakeCandidate>,
    pub exclude_task_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkProposal {
    pub target_task_id: String,
    pub target_text: String,
    pub target_status: String,
    /// `chain` or `subtask`.
    pub recommended: &'static str,
    pub score: f64,
    pub shared_terms: Vec<String>,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkNotes {
    pub on_new_task: String,
    pub on_target_task: String,
}

const STOPWORDS: &[&str] = &[
    "che", "con", "come", "cosa", "della", "dello", "delle", "degli", "dei", "dal", "dalla",
    "per", "più", "piu", "non", "nel", "nella", "nelle", "negli", "sul", "sulla", "sulle",
    "una", "uno", "gli", "questo", "questa", "queste", "questi", "quello", "quella",
    "sono", "essere", "fare", "fatto", "fatta", "deve", "devono", "serve", "solo", "anche",
    "senza", "dopo", "prima", "quando", "dove", "perche", "perché", "ma", "poi", "già", "gia",
    "task", "card", "board", "problema", "problemi", "cose", "roba", "adesso", "ora",
    "aggiungi", "aggiungere", "sistema", "sistemare", "fix", "fixare", "vedi", "vedere",
    "the", "and", "for", "with", "that", "this", "these", "those", "from", "into", "when",
    "where", "what", "which", "should", "would", "could", "will", "have", "has", "had",
    "are", "was", "were", "been", "being", "not", "but", "also", "your", "you", "its",
    "add", "make", "fixes", "issue", "issues", "thing", "things", "just", "some", "more",
];

pub const PROPOSAL_THRESHOLD: f64 = 0.34;
const MIN_SHARED_TERMS: usize = 2;

/// Lowercase, no accents, everything that is not a letter or digit splits.
pub fn tokenize(raw: &str) -> Vec<String> {
    let plain: String = raw.nfd().filter(|c| !('\u{300}'..='\u{36f}').contains(c)).collect();
    plain
        .to_lowercase()
        .split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit()))
        .filter(|t| t.len() >= 3 && !STOPWORDS.contains(t))
        .map(str::to_string)
        .collect()
}

fn unique(terms: &[String]) -> Vec<&str> {
    let mut seen = HashSet::new();
    terms.iter().map(String::as_str).filter(|t| seen.insert(*t)).collect()
}

fn status_label(status: &str) -> &'static str {
    match status {
        "backlog" => "in backlog",
        "todo" => "in coda",
        "in_progress" => "in corso",
        "review" => "in review",
        _ => "chiusa",
    }
}

/// The best proposal, or `None`: a new card.
pub fn propose_link(input: &ProposeLinkInput) -> Option<LinkProposal> {
    let query = tokenize(&format!("{}\n{}", input.text, input.description.as_deref().unwrap_or("")));
    if query.is_empty() {
        return None;
    }
    let candidates: Vec<&IntakeCandidate> = input
        .candidates
        .iter()
        .filter(|c| Some(&c.id) != input.exclude_task_id.as_ref() && matches!(c.status.as_str(), "backlog" | "todo" | "in_progress" | "review"))
        .collect();
    if candidates.is_empty() {
        return None;
    }
    let docs: Vec<Vec<String>> = candidates.iter().map(|c| tokenize(&format!("{}\n{}", c.text, c.description.as_deref().unwrap_or("")))).collect();
    let count = docs.len() as f64;
    let mut frequency: HashMap<&str, usize> = HashMap::new();
    for doc in &docs {
        for term in unique(doc) {
            *frequency.entry(term).or_default() += 1;
        }
    }
    let weight = |term: &str| match frequency.get(term) {
        Some(n) => (1.0 + count / *n as f64).ln(),
        None => (1.0 + count + 1.0).ln(),
    };
    let query = unique(&query);
    let query_mass: f64 = query.iter().map(|t| weight(t)).sum();
    if query_mass <= 0.0 {
        return None;
    }
    let mut best: Option<(LinkProposal, &str)> = None;
    for (c, doc) in candidates.iter().zip(&docs) {
        let terms: HashSet<&str> = doc.iter().map(String::as_str).collect();
        let mut shared: Vec<&str> = query.iter().copied().filter(|t| terms.contains(t)).collect();
        if shared.len() < MIN_SHARED_TERMS {
            continue;
        }
        let score = (shared.iter().map(|t| weight(t)).sum::<f64>() / query_mass).min(1.0);
        if score < PROPOSAL_THRESHOLD {
            continue;
        }
        // The terms are `[a-z0-9]`, where `localeCompare` and byte order agree.
        shared.sort_by(|a, b| weight(b).total_cmp(&weight(a)).then_with(|| a.cmp(b)));
        let recommended = if matches!(c.status.as_str(), "in_progress" | "review") { "chain" } else { "subtask" };
        let score = (score * 100.0 + 0.5).floor() / 100.0;
        let better = best.as_ref().is_none_or(|(b, updated)| {
            score > b.score || (score == b.score && (c.updated_at.as_str() > *updated || (c.updated_at == *updated && c.id < b.target_task_id)))
        });
        if !better {
            continue;
        }
        let words = shared.iter().take(4).map(|t| format!("«{t}»")).collect::<Vec<_>>().join(", ");
        let what = if recommended == "chain" {
            "sta ancora girando, quindi il testo nuovo sembra un seguito"
        } else {
            "è aperta e non è ancora partita, quindi il testo nuovo sembra un suo pezzo"
        };
        let proposal = LinkProposal {
            target_task_id: c.id.clone(),
            target_text: c.text.clone(),
            target_status: c.status.clone(),
            recommended,
            score,
            shared_terms: shared.iter().take(6).map(|t| t.to_string()).collect(),
            reason: format!("Stesso tema di «{}» ({}): parole in comune {words}. Quella card {what}.", c.text, status_label(&c.status)),
        };
        best = Some((proposal, &c.updated_at));
    }
    best.map(|(proposal, _)| proposal)
}

/// The note that goes in the thread of both cards. `kind` is `chain` or `subtask`.
pub fn link_notes(kind: &str, new_task_text: &str, target_text: &str, reason: &str) -> LinkNotes {
    if kind == "subtask" {
        return LinkNotes {
            on_new_task: format!("Intake: nato come **sottotask** di «{target_text}», su proposta accettata da te.\n\n{reason}"),
            on_target_task: format!("Intake: «{new_task_text}» è stato aggiunto come **sottotask** di questa card, su proposta accettata da te.\n\n{reason}"),
        };
    }
    LinkNotes {
        on_new_task: format!("Intake: **incatenato** a «{target_text}» su proposta accettata da te. Non parte finché quella card non chiude, poi riprende il filo nella sua conversazione.\n\n{reason}"),
        on_target_task: format!("Intake: «{new_task_text}» è **in attesa di questa card**. Parte da solo quando questa chiude, riprendendo questa conversazione.\n\n{reason}"),
    }
}
