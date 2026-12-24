//! D20, visual proof: writes the `visual-proof.json` entries that
//! `check-design-system` (spec-flow) wants for every touched component, from the
//! same review preview the card's thumbnail captures, and commits them itself.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use regress::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use topics_server_core::js;

use super::text::{group, is_match, js_regexes, replace_all};
use crate::ports::evidence::{PortResult, ProofTools};

pub const PROOF_WIDTHS: [u32; 4] = [375, 768, 1440, 3440];
/// The width whose shot also serves as the before and after reference.
const REFERENCE_WIDTH: &str = "1440";
const BEFORE_NAME: &str = "before-1440.jpg";
/// `SPAWN_TIMEOUT.write` and `.commit` of `server/lib/bounded-spawn.ts`.
const WRITE_TIMEOUT_MS: u64 = 120_000;
const COMMIT_TIMEOUT_MS: u64 = 300_000;
/// The limits `execFileSync` puts on the questions to git.
const QUESTION_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_ANSWER_BYTES: usize = 1024 * 1024;

js_regexes! {
    PROOF_ARTIFACT = r"\/visual-proof\.json$|\/visual-proof\/[^/]+$", "";
    PICTURE = r"\.(jpe?g|png|webp)$", "i";
    CHANGE = r"^(openspec\/changes\/[^/]+)\/", "";
    NOT_SLUG = "[^a-z0-9-]+", "i";
}

/// What to photograph and for whom.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProofRequest {
    pub cwd: PathBuf,
    pub base_ref: String,
    /// `None`: no page was reachable, `unavailable_reason` says why.
    pub url: Option<String>,
    pub branch_name: Option<String>,
    pub unavailable_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum VisualProofResult {
    Written { dir: String, written: Vec<String> },
    /// There was something to prove and it could not be: a person must know.
    Failed { failure: String },
}

fn read_config(cwd: &Path) -> Option<Value> {
    let raw: Value = serde_json::from_slice(&std::fs::read(cwd.join("spec-flow.completeness.json")).ok()?).ok()?;
    raw.get("designSystem").filter(|config| config.is_object()).cloned()
}

/// A list of strings of the configuration; anything else is an error of whoever wrote it.
fn config_list(config: &Value, key: &str) -> PortResult<Option<Vec<String>>> {
    match config.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => Vec::deserialize(value).map(Some).map_err(|e| format!("designSystem.{key}: {e}")),
    }
}

fn touched_ui_files(touched: &[String], config: &Value) -> PortResult<Vec<String>> {
    let extensions = config_list(config, "uiExtensions")?.unwrap_or_else(|| vec![".tsx".into()]);
    let roots = config_list(config, "uiRoots")?.unwrap_or_default();
    let exclude = config_list(config, "exclude")?.unwrap_or_default();
    let exclude = exclude.iter().map(|pattern| Regex::new(pattern).map_err(|e| format!("designSystem.exclude: {e}"))).collect::<Result<Vec<_>, _>>()?;
    let below = |file: &str, root: &str| file == root || file.strip_prefix(root.strip_suffix('/').unwrap_or(root)).is_some_and(|rest| rest.starts_with('/'));
    let is_ui = |file: &&String| {
        extensions.iter().any(|ext| file.ends_with(ext.as_str())) && roots.iter().any(|root| below(file, root)) && !exclude.iter().any(|re| is_match(re, file))
    };
    Ok(touched.iter().filter(is_ui).cloned().collect())
}

/// Where the proof lives: the openspec change the branch itself authored, else a
/// folder named after the branch. A change that only received proof artifacts
/// does not count, or a misplaced proof would pull the next ones there.
pub fn proof_dir_for(touched: &[String], branch_slug: &str) -> String {
    let change_of = |file: &str| CHANGE.find(file).and_then(|m| group(&m, file, 1).map(str::to_owned));
    touched
        .iter()
        .filter(|file| !is_match(&PROOF_ARTIFACT, file) && !is_match(&PICTURE, file))
        .filter_map(|file| change_of(file))
        .find(|change| !change.ends_with("/_visual-proof-auto"))
        .unwrap_or_else(|| format!("openspec/changes/_visual-proof-auto/{branch_slug}"))
}

/// A question to git with the limits of `execFileSync`; `None` when it fails.
async fn ask_git(cwd: &Path, args: &[&str]) -> Option<String> {
    let run = tokio::process::Command::new("git").args(args).current_dir(cwd).stdin(Stdio::null()).stderr(Stdio::inherit()).kill_on_drop(true).output();
    let answer = tokio::time::timeout(QUESTION_TIMEOUT, run).await.ok()?.ok()?;
    (answer.status.success() && answer.stdout.len() <= MAX_ANSWER_BYTES).then(|| String::from_utf8_lossy(&answer.stdout).into_owned())
}

/// The files the branch's own commits touched since `base_ref`: first parent
/// only, merges skipped, so a merge of main does not bring other cards' files.
pub async fn git_diff_names(cwd: &Path, base_ref: &str, tip_ref: &str) -> Vec<String> {
    let range = format!("{base_ref}..{tip_ref}");
    let out = ask_git(cwd, &["log", "--first-parent", "--no-merges", "--name-only", "--format=", &range]).await.unwrap_or_default();
    let mut seen = std::collections::HashSet::new();
    out.split('\n').filter(|name| !name.is_empty() && seen.insert(*name)).map(str::to_owned).collect()
}

/// Our own previous commit of the proof folder.
async fn last_proof_commit(cwd: &Path, dir: &str) -> Option<String> {
    let sha = ask_git(cwd, &["log", "-1", "--format=%H", "--", dir]).await?;
    Some(sha.trim().to_owned()).filter(|sha| !sha.is_empty())
}

async fn unchanged_since(cwd: &Path, commit: &str, files: &[String]) -> bool {
    let mut args = vec!["diff", "--name-only", commit, "HEAD", "--"];
    args.extend(files.iter().map(String::as_str));
    ask_git(cwd, &args).await.is_some_and(|names| names.trim().is_empty())
}

/// Commits the proof folder alone, so that nobody delivers these photos as their
/// own. Nothing to commit is not an error.
async fn commit_proof_dir(tools: &impl ProofTools, cwd: &Path, dir: &str, files: usize) {
    let args = |list: &[&str]| list.iter().map(|a| (*a).to_owned()).collect::<Vec<_>>();
    let add = tools.run_git(cwd, &args(&["add", "--", dir]), WRITE_TIMEOUT_MS, false).await;
    if add.code != 0 {
        return tools.log(&format!("[visual-proof] git add {dir} failed"), Some(&add.stderr));
    }
    let message = format!("chore: write D20 visual proof for {files} file(s)");
    let commit = tools.run_git(cwd, &args(&["commit", "-m", &message, "--", dir]), COMMIT_TIMEOUT_MS, true).await;
    if commit.code != 0 {
        tools.log(&format!("[visual-proof] commit of {dir} failed (often just \"nothing to commit\")"), Some(&commit.stderr));
    }
}

/// Cheap question with no screenshot: is there any touched component to prove?
pub async fn has_touched_ui_files(tools: &impl ProofTools, cwd: &Path, base_ref: &str) -> PortResult<bool> {
    let Some(config) = read_config(cwd) else { return Ok(false) };
    Ok(!touched_ui_files(&tools.diff_names(cwd, base_ref).await, &config)?.is_empty())
}

/// The card's own base branch, never a fixed `main`.
pub fn proof_base_ref(base_branch: Option<&str>) -> String {
    format!("origin/{}", base_branch.filter(|b| !b.is_empty()).unwrap_or("main"))
}

/// The component of an entry; an entry that is null cannot be read.
fn component_of(entry: &Value) -> PortResult<Option<&str>> {
    if entry.is_null() {
        return Err("visual-proof.json holds a null entry".into());
    }
    Ok(entry.get("component").and_then(Value::as_str))
}

fn find_entry<'e>(entries: &'e [Value], wanted: impl Fn(&str) -> bool) -> PortResult<Option<&'e Value>> {
    for entry in entries {
        if component_of(entry)?.is_some_and(&wanted) {
            return Ok(Some(entry));
        }
    }
    Ok(None)
}

fn prior_entries(tools: &impl ProofTools, path: &Path) -> Vec<Value> {
    if !path.exists() {
        return Vec::new();
    }
    let parsed = std::fs::read(path).map_err(|e| e.to_string()).and_then(|raw| serde_json::from_str(&String::from_utf8_lossy(&raw)).map_err(|e| e.to_string()));
    match parsed {
        Ok(Value::Array(entries)) => entries,
        Ok(_) => Vec::new(),
        Err(error) => {
            tools.log(&format!("[visual-proof] {} unreadable, starting fresh", path.display()), Some(&error));
            Vec::new()
        }
    }
}

fn branch_slug(branch: Option<&str>) -> String {
    let dashed = replace_all(&NOT_SLUG, branch.unwrap_or("worktree"), |_| "-");
    let slug = dashed.trim_matches('-');
    if slug.is_empty() { "worktree".into() } else { slug.into() }
}

/// Photographs the four widths, writes the entries of every touched component and
/// commits their folder. A round is abandoned rather than written by half.
///
/// `Ok(None)`: nothing to do (not configured, no component touched, or the same
/// files already proven). `Err` is what the TypeScript writer throws.
pub async fn write_visual_proof(tools: &impl ProofTools, request: &ProofRequest) -> PortResult<Option<VisualProofResult>> {
    let cwd = &request.cwd;
    let Some(config) = read_config(cwd) else { return Ok(None) };
    let touched = tools.diff_names(cwd, &request.base_ref).await;
    let ui_files = touched_ui_files(&touched, &config)?;
    if ui_files.is_empty() {
        return Ok(None);
    }
    let Some(url) = request.url.as_deref().filter(|url| !url.is_empty()) else {
        let failure = request.unavailable_reason.clone().unwrap_or_else(|| "nessuna pagina utile da fotografare".into());
        return Ok(Some(VisualProofResult::Failed { failure }));
    };

    let dir = proof_dir_for(&touched, &branch_slug(request.branch_name.as_deref()));
    let folder = cwd.join(&dir);
    let proof_path = folder.join("visual-proof.json");
    let prior = prior_entries(tools, &proof_path);
    let mut all_proven = true;
    for file in &ui_files {
        if find_entry(&prior, |component| component == file)?.is_none() {
            all_proven = false;
            break;
        }
    }
    if all_proven {
        if let Some(commit) = last_proof_commit(cwd, &dir).await {
            if unchanged_since(cwd, &commit, &ui_files).await {
                return Ok(None);
            }
        }
    }
    if let Err(error) = std::fs::create_dir_all(&folder) {
        tools.log(&format!("[visual-proof] mkdir {dir} failed"), Some(&error.to_string()));
        return Ok(None);
    }

    // The previous round's shot is set aside before this round overwrites it: the
    // reference is a real "before".
    let is_touched = |component: &str| ui_files.iter().any(|file| file == component);
    let mut reference = None;
    let prior_image = find_entry(&prior, is_touched)?.and_then(|entry| entry.get("widths")?.get(REFERENCE_WIDTH));
    match prior_image {
        None | Some(Value::Null | Value::Bool(false)) => {}
        Some(Value::String(name)) if name.is_empty() => {}
        Some(Value::String(name)) => {
            let image = folder.join(name.trim_start_matches('/'));
            if image.exists() {
                match std::fs::copy(&image, folder.join(BEFORE_NAME)) {
                    Ok(_) => reference = Some(BEFORE_NAME.to_owned()),
                    Err(error) => tools.log(&format!("[visual-proof] could not keep {name} as the before shot"), Some(&error.to_string())),
                }
            }
        }
        Some(_) => return Err("visual-proof.json: the name of an image is not a string".into()),
    }

    // One page for every component, one shot at a time. JPEG: these files stay in
    // the history of the repository.
    let mut widths = serde_json::Map::new();
    for width in PROOF_WIDTHS {
        let name = format!("review-{width}.jpg");
        if !tools.screenshot(url, &folder.join(&name), width, 70).await? {
            let failure = format!("screenshot at {width}px failed");
            tools.log(&format!("[visual-proof] {failure}: abandoning this round rather than write a half proof"), None);
            return Ok(Some(VisualProofResult::Failed { failure }));
        }
        widths.insert(width.to_string(), name.into());
    }
    // The first round has no "before": its own shot is the only picture there is.
    let reference = reference.unwrap_or_else(|| format!("review-{REFERENCE_WIDTH}.jpg"));

    let mut entries = Vec::new();
    for entry in &prior {
        if !component_of(entry)?.is_some_and(is_touched) {
            entries.push(entry.clone());
        }
    }
    entries.extend(ui_files.iter().map(|component| json!({ "component": component, "widths": widths, "reference": reference })));
    let mut text = pretty(&Value::Array(entries), 0);
    text.push('\n');
    std::fs::write(&proof_path, text).map_err(|e| e.to_string())?;
    commit_proof_dir(tools, cwd, &dir, ui_files.len()).await;
    Ok(Some(VisualProofResult::Written { dir, written: ui_files }))
}

/// `JSON.stringify(value, null, 2)`.
fn pretty(value: &Value, depth: usize) -> String {
    let lines = |open: char, close: char, items: Vec<String>| {
        let inside = "  ".repeat(depth + 1);
        format!("{open}\n{inside}{}\n{}{close}", items.join(&format!(",\n{inside}")), "  ".repeat(depth))
    };
    match value {
        Value::Array(items) if !items.is_empty() => lines('[', ']', items.iter().map(|item| pretty(item, depth + 1)).collect()),
        Value::Object(map) if !map.is_empty() => {
            // Keys that are whole numbers come first, in their order.
            let index = |key: &str| key.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == key);
            let mut entries: Vec<_> = map.iter().collect();
            entries.sort_by_key(|(key, _)| index(key).map_or((1, 0), |n| (0, n)));
            lines('{', '}', entries.iter().map(|(key, item)| format!("{}: {}", js::stringify(&key.as_str().into()), pretty(item, depth + 1))).collect())
        }
        scalar => js::stringify(scalar),
    }
}
