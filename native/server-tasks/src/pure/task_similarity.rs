//! `shared/task-similarity.ts`: whether two cards say the same thing.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::{Captures, Regex};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

use super::js_text::{collapse_spaces, head, pattern, trim};

/// A card as the comparison reads it: typed, or the JSON object of a row.
pub trait Similar {
    fn id(&self) -> &str;
    fn text(&self) -> &str;
    fn description(&self) -> Option<&str>;
    fn created_at(&self) -> Option<&str>;
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SimilarTask {
    pub id: String,
    pub text: String,
    pub description: Option<String>,
    pub created_at: Option<String>,
}

impl Similar for SimilarTask {
    fn id(&self) -> &str {
        &self.id
    }
    fn text(&self) -> &str {
        &self.text
    }
    fn description(&self) -> Option<&str> {
        self.description.as_deref()
    }
    fn created_at(&self) -> Option<&str> {
        self.created_at.as_deref()
    }
}

impl Similar for Value {
    fn id(&self) -> &str {
        self["id"].as_str().unwrap_or("")
    }
    fn text(&self) -> &str {
        self["text"].as_str().unwrap_or("")
    }
    fn description(&self) -> Option<&str> {
        self["description"].as_str()
    }
    fn created_at(&self) -> Option<&str> {
        self["createdAt"].as_str()
    }
}

const DESCRIPTION_CHARS: usize = 400;
const MIN_DESCRIPTION_CONTENT: usize = 3;
pub const DUPLICATE_THRESHOLD: f64 = 0.72;
pub const NEIGHBOUR_THRESHOLD: f64 = 0.55;
const STOPWORDS: &str = "a ad ai al alla alle allo anche che chi ci col come con cui da dai dal dalla de dei del della delle dello di e ed gli ha hanno i il in io la le lo ma me mi ne nel nella nelle non o per piu quando quello questa queste questi questo se si sono su sul sulla sulle te ti tra un una uno va ver an and are as at be but by for from is it its of on or that the then this to was were with";

fn is_anchor(token: &str) -> bool {
    let commit = (7..=12).contains(&token.len())
        && token.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && token.bytes().any(|b| b.is_ascii_digit());
    token.starts_with(|c: char| c.is_ascii_digit()) || token.contains(['_', '/', '.']) || commit
}

pub fn normalize_task_text(raw: &str) -> String {
    static LEAD: LazyLock<Regex> = LazyLock::new(|| pattern(r"^[{S}\p{Emoji_Presentation}\p{Extended_Pictographic}]*"));
    static NUMBERING: LazyLock<Regex> = LazyLock::new(|| pattern(r"^(?:[(\[]?[0-9]+[a-z]?[.)\]][{S}]*)+"));
    static BULLET: LazyLock<Regex> = LazyLock::new(|| pattern(r"^[-*•+][{S}]+"));
    static QUOTES: LazyLock<Regex> = LazyLock::new(|| pattern("[«»\"'`´“”‘’]"));
    let folded: String = raw.nfd().filter(|c| !('\u{300}'..='\u{36f}').contains(c)).collect();
    let lower = folded.to_lowercase();
    let s = LEAD.replace(&lower, "");
    let s = NUMBERING.replace(&s, "");
    let s = BULLET.replace(&s, "");
    let s = QUOTES.replace_all(&s, " ");
    trim(&collapse_spaces(&s)).to_string()
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Tokens {
    pub content: Vec<String>,
    pub anchors: Vec<String>,
}

fn unique(mut list: Vec<String>) -> Vec<String> {
    list.sort();
    list.dedup();
    list
}

pub fn tokenize_task_text(raw: &str) -> Tokens {
    static IDENTIFIER: LazyLock<Regex> = LazyLock::new(|| pattern("[a-z0-9]+(?:[_/.][a-z0-9]+)+"));
    static STOP: LazyLock<HashSet<&str>> = LazyLock::new(|| STOPWORDS.split(' ').collect());
    let norm = normalize_task_text(raw);
    let mut anchors = Vec::new();
    let mut content = Vec::new();
    let rest = IDENTIFIER.replace_all(&norm, |m: &Captures| {
        anchors.push(m[0].to_string());
        content.push(m[0].to_string());
        " "
    });
    for word in rest.split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit())) {
        if word.is_empty() || STOP.contains(word) || (word.len() < 2 && !word.starts_with(|c: char| c.is_ascii_digit())) {
            continue;
        }
        content.push(word.to_string());
        if is_anchor(word) {
            anchors.push(word.to_string());
        }
    }
    Tokens { content: unique(content), anchors: unique(anchors) }
}

fn dice(a: &[String], b: &[String]) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let set: HashSet<&String> = b.iter().collect();
    let shared = a.iter().filter(|t| set.contains(t)).count();
    (2 * shared) as f64 / (a.len() + b.len()) as f64
}

fn anchors_compatible(a: &[String], b: &[String]) -> bool {
    let (small, big) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    let set: HashSet<&String> = big.iter().collect();
    small.iter().all(|t| set.contains(t))
}

#[derive(Debug, Clone, Serialize)]
pub struct DuplicateVerdict {
    pub score: f64,
    pub duplicate: bool,
    /// `identical`, `near`, `anchors-differ`, `below-threshold` or `too-short`.
    pub reason: &'static str,
}

struct Prepared {
    norm: String,
    tokens: Tokens,
    description: Option<Vec<String>>,
}

fn prepare(raw: &str, description: Option<&str>) -> Prepared {
    let description = description
        .filter(|d| !d.is_empty())
        .map(|d| tokenize_task_text(&head(d, DESCRIPTION_CHARS)).content)
        .filter(|c| c.len() >= MIN_DESCRIPTION_CONTENT);
    Prepared { norm: normalize_task_text(raw), tokens: tokenize_task_text(raw), description }
}

fn verdict(a: &Prepared, b: &Prepared, threshold: f64) -> DuplicateVerdict {
    let made = |score, duplicate, reason| DuplicateVerdict { score, duplicate, reason };
    if !a.norm.is_empty() && a.norm == b.norm {
        return made(1.0, true, "identical");
    }
    let title = dice(&a.tokens.content, &b.tokens.content);
    if a.tokens.content.len() < 3 || b.tokens.content.len() < 3 {
        return made(title, false, "too-short");
    }
    if !anchors_compatible(&a.tokens.anchors, &b.tokens.anchors) {
        return made(title, false, "anchors-differ");
    }
    let described = a.description.as_ref().zip(b.description.as_ref()).map_or(0.0, |(x, y)| dice(x, y));
    let score = title.max(described);
    if score < threshold {
        made(score, false, "below-threshold")
    } else {
        made(score, true, "near")
    }
}

pub fn compare_tasks(a: &str, b: &str, threshold: f64, description_a: Option<&str>, description_b: Option<&str>) -> DuplicateVerdict {
    verdict(&prepare(a, description_a), &prepare(b, description_b), threshold)
}

#[derive(Debug, Clone, Serialize)]
pub struct Neighbour<T = SimilarTask> {
    pub task: T,
    pub score: f64,
    pub duplicate: bool,
}

#[derive(Debug, Clone, Default)]
pub struct NeighbourOptions<'a> {
    pub limit: Option<usize>,
    pub min_score: Option<f64>,
    pub description: Option<&'a str>,
}

pub fn find_neighbours<T: Similar + Clone>(text: &str, candidates: &[T], opts: &NeighbourOptions) -> Vec<Neighbour<T>> {
    let min = opts.min_score.unwrap_or(NEIGHBOUR_THRESHOLD);
    let new = prepare(text, opts.description);
    let mut out: Vec<Neighbour<T>> = candidates
        .iter()
        .filter_map(|task| {
            let v = verdict(&new, &prepare(task.text(), task.description()), DUPLICATE_THRESHOLD);
            (v.score >= min || v.duplicate).then(|| Neighbour { task: task.clone(), score: v.score, duplicate: v.duplicate })
        })
        .collect();
    out.sort_by(|x, y| y.duplicate.cmp(&x.duplicate).then_with(|| y.score.total_cmp(&x.score)));
    out.truncate(opts.limit.unwrap_or(5));
    out
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateGroup<T = SimilarTask> {
    pub survivor: T,
    pub duplicates: Vec<T>,
    pub min_score: f64,
}

/// `localeCompare` for dates and ids: letters before their case.
fn collate(a: &str, b: &str) -> std::cmp::Ordering {
    a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| b.cmp(a))
}

pub fn find_duplicate_groups<T: Similar + Clone>(tasks: &[T]) -> Vec<DuplicateGroup<T>> {
    let mut ordered: Vec<&T> = tasks.iter().collect();
    ordered.sort_by(|a, b| collate(a.created_at().unwrap_or(""), b.created_at().unwrap_or("")).then_with(|| collate(a.id(), b.id())));
    let prepared: Vec<Prepared> = ordered.iter().map(|t| prepare(t.text(), t.description())).collect();
    let mut taken = vec![false; ordered.len()];
    let mut groups = Vec::new();
    for i in 0..ordered.len() {
        if taken[i] {
            continue;
        }
        let mut duplicates = Vec::new();
        let mut min_score = 1.0_f64;
        for j in i + 1..ordered.len() {
            if taken[j] {
                continue;
            }
            let v = verdict(&prepared[i], &prepared[j], DUPLICATE_THRESHOLD);
            if !v.duplicate {
                continue;
            }
            taken[j] = true;
            duplicates.push(ordered[j].clone());
            min_score = min_score.min(v.score);
        }
        if duplicates.is_empty() {
            continue;
        }
        taken[i] = true;
        groups.push(DuplicateGroup { survivor: ordered[i].clone(), duplicates, min_score });
    }
    groups.sort_by(|a, b| b.duplicates.len().cmp(&a.duplicates.len()).then_with(|| b.min_score.total_cmp(&a.min_score)));
    groups
}
