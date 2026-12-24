//! `server/services/revisione-pr.ts`: the automatic review of open pull
//! requests. `gh`, `git` and the reviewing model are behind [`PrReviewDeps`].

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use topics_server_core::js;

use super::jsx::{self, Env};
use super::ports::PrReviewDeps;

pub const REVIEW_PR_MODEL: &str = "claude-haiku-5-5";
pub const REVIEW_TIMEOUT_MS: u64 = 20 * 60_000;
pub const POLL_INTERVAL_MS: f64 = 10.0 * 60_000.0;
const MAX_ATTEMPTS: i64 = 3;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrReviewConfig {
    pub repo: String,
    pub workflow_path: String,
    pub data_dir: PathBuf,
    pub interval_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenPr {
    pub number: i64,
    pub title: String,
    pub base_ref_name: String,
    pub head_ref_oid: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardRequest {
    pub repo: String,
    pub idempotency_key: String,
    pub title: String,
    pub description: String,
}

pub fn read_pr_review_config(env: &Env, app_data_dir: &Path) -> Option<PrReviewConfig> {
    let repo = jsx::trim(jsx::var(env, "REVIEW_PR_REPO")?).to_string();
    let workflow_path = jsx::trim(jsx::var(env, "REVIEW_PR_WORKFLOW")?).to_string();
    if repo.is_empty() || workflow_path.is_empty() {
        return None;
    }
    let interval = jsx::var(env, "REVIEW_PR_INTERVAL_MS").and_then(|v| jsx::trim(v).parse::<f64>().ok()).filter(|n| *n > 0.0);
    Some(PrReviewConfig { repo, workflow_path, data_dir: app_data_dir.join("revisione-pr"), interval_ms: interval.unwrap_or(POLL_INTERVAL_MS) })
}

pub fn review_key(pr: &OpenPr) -> String {
    format!("{}@{}", pr.number, pr.head_ref_oid)
}

pub fn pending_pull_requests(open: &[OpenPr], done: &HashSet<String>) -> Vec<OpenPr> {
    open.iter().filter(|pr| !done.contains(&review_key(pr))).cloned().collect()
}

pub fn build_review_prompt(workflow_path: &str, repo: &str, base: &str, head: &str, context: Option<&str>) -> String {
    let mut payload = json!({ "repo": repo, "base": base, "head": head });
    if let Some(context) = context.filter(|c| !c.is_empty()) {
        payload["contesto"] = json!(context);
    }
    payload["modello"] = json!("haiku");
    payload["lenti"] = json!([
        { "key": "correttezza", "lens": "Correttezza del comportamento cambiato: casi limite che capitano davvero, regressioni rispetto alla base." }, // allow-italian: prompt Bun sends
        { "key": "robustezza", "lens": "Robustezza nell'ambiente vero: errori di servizi esterni, concorrenza, un'eccezione o un evento perso, ordine dei passi di build e deploy." }, // allow-italian: prompt Bun sends
    ]);
    format!(
        "Esegui il workflow di revisione «revisione-pr» (file {workflow_path}) con args {}.\nRestituisci solo il risultato del workflow, in JSON.", // allow-italian: prompt Bun sends
        js::stringify(&payload)
    )
}

static REPO_IN_URL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[:/]([^/:\s]+/[^/:\s]+?)(?:\.git)?/?$").expect("constant"));

pub fn repo_from_remote_url(url: &str) -> Option<String> {
    REPO_IN_URL.captures(jsx::trim(url)).map(|c| c[1].to_string())
}

pub fn find_project_dir_for_repo(repo: &str, dirs: &[String], remote_of: &dyn Fn(&str) -> Option<String>) -> Option<String> {
    let want = repo.to_lowercase();
    dirs.iter()
        .find(|dir| remote_of(dir).and_then(|url| repo_from_remote_url(&url)).is_some_and(|found| found.to_lowercase() == want))
        .cloned()
}

/// The confirmed defects of a workflow verdict, `None` when it cannot be read.
pub fn parse_defects(raw: &str) -> Option<Vec<Value>> {
    let mut text = raw.to_string();
    if let Ok(envelope) = serde_json::from_str::<Value>(raw) {
        match &envelope["result"] {
            Value::String(inner) => text = inner.clone(),
            inner @ (Value::Object(_) | Value::Array(_)) => text = js::stringify(inner),
            _ => {}
        }
    }
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    if end <= start {
        return None;
    }
    let verdict: Value = serde_json::from_str(&text[start..=end]).ok()?;
    let list = verdict["reggono"].as_array()?;
    Some(list.iter().filter(|d| d["title"].is_string()).cloned().collect())
}

/// A JSON value inside a template string, for the fields a model may leave odd.
fn shown(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) if n.as_f64() != Some(0.0) => Some(js::number(n.as_f64().unwrap_or(f64::NAN))),
        Value::Bool(true) => Some("true".into()),
        Value::Object(_) => Some("[object Object]".into()),
        Value::Array(list) => Some(list.iter().map(|v| shown(v).unwrap_or_default()).collect::<Vec<_>>().join(",")),
        _ => None,
    }
}

pub fn build_card(repo: &str, pr: &OpenPr, defects: &[Value], verdict_file: &str) -> CardRequest {
    let mut description = vec![
        format!("PR: https://github.com/{repo}/pull/{} ({})", pr.number, pr.title),
        format!("Commit rivisto: {}", pr.head_ref_oid), // allow-italian: card text Bun writes
        String::new(),
        "Difetti confermati dalla revisione automatica (modello economico):".into(), // allow-italian: card text Bun writes
    ];
    for d in defects {
        let place = shown(&d["file"]).map(|f| format!(" ({f}{})", shown(&d["line"]).map(|l| format!(":{l}")).unwrap_or_default())).unwrap_or_default();
        let severity = shown(&d["severity"]).map(|s| format!("[{s}] ")).unwrap_or_default();
        let scenario = shown(&d["scenario"]).map(|s| format!("\n  Scenario: {s}")).unwrap_or_default();
        description.push(format!("- {severity}{}{place}{scenario}", d["title"].as_str().unwrap_or_default()));
    }
    description.push(String::new());
    description.push(format!("Esito completo: {verdict_file}")); // allow-italian: card text Bun writes
    let count = defects.len();
    let word = if count == 1 { "difetto confermato" } else { "difetti confermati" }; // allow-italian: card text Bun writes
    CardRequest {
        repo: repo.into(),
        idempotency_key: format!("revisione-pr:{repo}:{}", review_key(pr)),
        title: format!("Revisione automatica PR #{}: {count} {word}", pr.number), // allow-italian: card text Bun writes
        description: description.join("\n"),
    }
}

struct State {
    done: Vec<String>,
    attempts: Map<String, Value>,
}

fn load_state(dir: &Path) -> Result<Option<State>, String> {
    let Ok(raw) = std::fs::read_to_string(dir.join("reviewed.json")) else { return Ok(None) };
    let parsed: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    if parsed.is_null() {
        return Err("state file holds null".into());
    }
    let done = parsed["done"].as_array().map(|l| l.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default();
    Ok(Some(State { done, attempts: parsed["attempts"].as_object().cloned().unwrap_or_default() }))
}

fn save_state(dir: &Path, state: &State) -> Result<(), String> {
    let text = js::stringify(&json!({ "done": state.done, "attempts": state.attempts }));
    std::fs::write(dir.join("reviewed.json"), text).map_err(|e| e.to_string())
}

/// One pass: at most one pull request reviewed. Returns the keys it closed.
pub fn tick_pr_review(cfg: &PrReviewConfig, deps: &dyn PrReviewDeps) -> Result<Vec<String>, String> {
    let dir = cfg.data_dir.as_path();
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let open = deps.list_open_prs(&cfg.repo)?;
    let Some(mut state) = load_state(dir)? else {
        save_state(dir, &State { done: open.iter().map(review_key).collect(), attempts: Map::new() })?;
        deps.log(&format!("prima accensione: {} PR aperte registrate come già viste, nessuna revisione", open.len()), None); // allow-italian: log line Bun writes
        return Ok(Vec::new());
    };
    let done: HashSet<String> = state.done.iter().cloned().collect();
    let attempts: HashMap<String, i64> = state.attempts.iter().filter_map(|(k, v)| v.as_i64().map(|n| (k.clone(), n))).collect();
    let tried = |pr: &OpenPr| attempts.get(&review_key(pr)).copied().unwrap_or(0);
    let mut pending = pending_pull_requests(&open, &done);
    pending.sort_by(|a, b| tried(a).cmp(&tried(b)).then(a.number.cmp(&b.number)));
    let Some(pr) = pending.first() else { return Ok(Vec::new()) };
    if !deps.has_board(&cfg.repo)? {
        deps.log(&format!("nessun progetto sulla board possiede {}: la PR #{} aspetta", cfg.repo, pr.number), None); // allow-italian: log line Bun writes
        return Ok(Vec::new());
    }
    let key = review_key(pr);
    let clone = dir.join("clone.git").to_string_lossy().into_owned();
    let attempt = (|| -> Result<(), String> {
        let (base, head) = deps.prepare_refs(&clone, &cfg.repo, pr)?;
        let context = format!("PR #{} del repository {}: {}", pr.number, cfg.repo, pr.title); // allow-italian: prompt Bun sends
        let prompt = build_review_prompt(&cfg.workflow_path, &clone, &base, &head, Some(&context));
        let raw = deps.run_review(&prompt, &dir.to_string_lossy())?;
        let verdict = dir.join(format!("esito-{}-{}.json", pr.number, jsx::head16(&pr.head_ref_oid, 12)));
        std::fs::write(&verdict, &raw).map_err(|e| e.to_string())?;
        let defects = parse_defects(&raw).ok_or("esito del workflow illeggibile")?; // allow-italian: error Bun logs
        if !defects.is_empty() {
            deps.open_card(&build_card(&cfg.repo, pr, &defects, &verdict.to_string_lossy()))?;
        }
        Ok(())
    })();
    match attempt {
        Ok(()) => {
            state.done.push(key.clone());
            state.attempts.shift_remove(&key);
            save_state(dir, &state)?;
            Ok(vec![key])
        }
        Err(error) => {
            let n = tried(pr) + 1;
            state.attempts.insert(key.clone(), json!(n));
            if n >= MAX_ATTEMPTS {
                state.done.push(key);
                deps.log(&format!("PR #{}: revisione fallita {n} volte, la lascio", pr.number), Some(&error)); // allow-italian: log line Bun writes
            } else {
                deps.log(&format!("PR #{}: revisione fallita ({n}/{MAX_ATTEMPTS}), riprova a un giro successivo", pr.number), Some(&error)); // allow-italian: log line Bun writes
            }
            save_state(dir, &state)?;
            Ok(Vec::new())
        }
    }
}

/// The commands of `createPrReviewDeps`, for whoever runs processes:
/// `(program, arguments)`.
pub mod commands {
    use super::{OpenPr, REVIEW_PR_MODEL};

    type Command = (&'static str, Vec<String>);

    fn owned(args: &[&str]) -> Vec<String> {
        args.iter().map(|a| a.to_string()).collect()
    }

    pub fn list_open_prs(repo: &str) -> Command {
        ("gh", owned(&["pr", "list", "-R", repo, "--state", "open", "--limit", "100", "--json", "number,title,baseRefName,headRefOid"]))
    }

    /// Clone (only when `<clone>/HEAD` is missing), fetch and merge-base, plus the head ref.
    pub fn prepare_refs(clone: &str, repo: &str, pr: &OpenPr, clone_exists: bool) -> (Vec<Command>, String) {
        let base = format!("refs/revisione/base/{}", pr.base_ref_name);
        let head = format!("refs/revisione/pr/{}", pr.number);
        let mut out = Vec::new();
        if !clone_exists {
            out.push(("git", owned(&["clone", "--quiet", "--bare", &format!("https://github.com/{repo}.git"), clone])));
        }
        out.push(("git", owned(&["-C", clone, "fetch", "--quiet", "--force", "origin", &format!("+refs/heads/{}:{base}", pr.base_ref_name), &format!("+refs/pull/{}/head:{head}", pr.number)])));
        out.push(("git", owned(&["-C", clone, "merge-base", &base, &head])));
        (out, head)
    }

    pub fn run_review(prompt: &str) -> Command {
        ("claude", owned(&["-p", prompt, "--model", REVIEW_PR_MODEL, "--output-format", "json", "--permission-mode", "bypassPermissions"]))
    }

    /// Set on the reviewing process.
    pub const REVIEW_ENV: (&str, &str) = ("CLAUDE_CODE_DISABLE_BACKGROUND_TASKS", "1");
}
