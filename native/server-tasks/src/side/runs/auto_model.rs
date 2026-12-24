//! Automatic model selection for dispatched cards and the dispatcher's
//! questions about it (`server/services/task-auto-model.ts`).

use serde_json::Value;

use super::auto_plan::{pick_coding_task_plan, prefer, supported_efforts, CodingModel, PlanDeps, TaskPlan, JUDGE};
use super::coding_models::{self as coding, Snapshot};
use crate::api::{Result, TaskError};
use crate::ports::{Completion, RunPorts};

const CLAUDE_TASK_RUNTIMES: [&str; 2] = ["topics", "claude-code"];
const EFFORT_TIERS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

fn claude_description(family: Option<&str>) -> &'static str {
    match family {
        Some("haiku") => "Fast affordable model for bounded routine tasks.",
        Some("sonnet") => "Balanced coding workhorse for everyday multi-file work.",
        Some("opus") => "Highly capable model for complex and demanding coding work.",
        Some("fable") => "Highest capability for the hardest reasoning and complex coding work.",
        _ => "Available Claude coding model.",
    }
}

fn is_claude_runtime(name: &str) -> bool {
    CLAUDE_TASK_RUNTIMES.contains(&name)
}

fn without_date(model: &str) -> &str {
    let bytes = model.as_bytes();
    let n = bytes.len();
    if n >= 9 && bytes[n - 9] == b'-' && bytes[n - 8..].iter().all(u8::is_ascii_digit) {
        &model[..n - 9]
    } else {
        model
    }
}

/// The candidates of Automatic: ready runtimes that are not held.
pub fn automatic_task_models(ports: &dyn RunPorts, snapshot: Option<&Snapshot>, codex: &[CodingModel], is_held: &dyn Fn(&str) -> bool) -> Vec<CodingModel> {
    let providers = snapshot.map(|s| s.providers.as_slice()).unwrap_or_default();
    let catalog: Vec<String> = providers.iter().filter(|e| is_claude_runtime(&e.name)).flat_map(|e| e.models.clone()).collect();
    let current = ports.claude_model_generations(&catalog);
    let mut out = Vec::new();
    for entry in providers {
        if entry.status != "ready" || is_held(&entry.name) {
            continue;
        }
        if entry.name == "codex" {
            out.extend(codex.iter().filter(|m| entry.models.contains(&m.slug)).map(|m| CodingModel { provider: entry.name.clone(), ..m.clone() }));
            continue;
        }
        if !is_claude_runtime(&entry.name) {
            continue;
        }
        for slug in &entry.models {
            if !slug.starts_with("claude-") || current.get(slug) != Some(&true) {
                continue;
            }
            out.push(CodingModel {
                slug: slug.clone(),
                provider: entry.name.clone(),
                description: claude_description(ports.claude_family(without_date(slug)).as_deref()).into(),
                default_effort: Some("medium".into()),
                efforts: EFFORT_TIERS.iter().map(|e| e.to_string()).collect(),
            });
        }
    }
    out
}

fn unavailable(message: String) -> TaskError {
    TaskError::new("task_model_unavailable", message)
}

/// Keeps the planner's runtime through topic creation.
pub fn automatic_task_provider(provider: &str, model: Option<&str>, snapshot: Option<&Snapshot>) -> Result<String> {
    let entry = snapshot.and_then(|s| coding::entry(s, provider));
    if entry.is_some_and(|e| e.status == "loading") {
        return Err(coding::pending(provider, None));
    }
    let supported = provider == "codex" || is_claude_runtime(provider);
    let ready = entry.is_some_and(|e| e.status == "ready");
    if supported && !ready {
        let model = model.unwrap_or("the model");
        return Err(coding::pending(provider, Some(format!("The {provider} model catalog is not ready yet, so {model} cannot start. The card stays queued."))));
    }
    let listed = model.filter(|m| !m.is_empty()).is_some_and(|m| entry.is_some_and(|e| e.models.iter().any(|x| x == m)));
    if !ready || !listed || !supported {
        let model = model.unwrap_or("this model");
        return Err(unavailable(format!("The selected coding runtime {provider} is unavailable for {model}. Refresh its connection and retry.")));
    }
    Ok(provider.into())
}

#[derive(Debug, Default)]
pub struct PickOptions<'a> {
    pub selection: Option<&'a str>,
    pub topics_routing: bool,
    pub required_effort: Option<&'a str>,
}

/// General Auto compares eligible runtimes; a runtime alias restricts them.
pub fn pick_automatic_task_model(
    ports: &dyn RunPorts,
    title: &str,
    description: Option<&str>,
    options: &PickOptions,
    snapshot: Option<&Snapshot>,
    is_held: &dyn Fn(&str) -> bool,
) -> Result<TaskPlan> {
    let restricted = coding::selection(options.selection).0;
    if restricted.is_some() {
        coding::provider_for_model(options.selection, snapshot, options.topics_routing)?;
    }
    let restricted = restricted.as_deref();
    let eligible: Vec<CodingModel> = automatic_task_models(ports, snapshot, &ports.codex_models(), is_held)
        .into_iter()
        .filter(|m| restricted.is_none_or(|r| m.provider == r))
        .collect();
    let via_engine = options.topics_routing && restricted != Some("topics");
    let routes_through_engine = |m: &CodingModel| via_engine && coding::routes_to_topics(&m.provider, Some(&m.slug), snapshot) == Ok(true);
    let targets: Vec<&CodingModel> = eligible.iter().filter(|m| m.provider != "topics").collect();
    let providers = snapshot.map(|s| s.providers.as_slice()).unwrap_or_default();
    if via_engine && !targets.iter().any(|m| m.provider != "codex") && eligible.iter().any(|m| m.provider == "topics") {
        let discovering = providers.iter().find(|p| p.status == "loading" && p.name != "topics" && is_claude_runtime(&p.name) && !is_held(&p.name));
        if let Some(found) = discovering {
            return Err(coding::pending(&found.name, None));
        }
    }
    let models: Vec<CodingModel> = if via_engine {
        let engine_only = eligible.iter().filter(|m| m.provider == "topics" && !targets.iter().any(|t| coding::native_model_id(&t.slug) == m.slug));
        targets.iter().copied().chain(engine_only).cloned().collect()
    } else {
        eligible.clone()
    };
    let loading = |p: &coding::ProviderEntry| {
        p.status == "loading"
            && match restricted {
                Some(r) => p.name == r,
                None => !is_held(&p.name) && (p.name == "codex" || p.name == "topics" || is_claude_runtime(&p.name)),
            }
    };
    if models.is_empty() && providers.iter().any(loading) {
        return Err(TaskError::new("task_provider_pending", "Waiting for coding provider discovery."));
    }
    let engine_served: Vec<CodingModel> = models.iter().filter(|m| m.provider == "topics" || routes_through_engine(m)).cloned().collect();
    let deps = PlanDeps { models: &models, judges: (!engine_served.is_empty()).then_some(&engine_served), required_effort: options.required_effort };
    let run = |mut request: Completion| {
        let judged = models.iter().find(|m| m.provider == request.provider && m.slug == request.model);
        if judged.is_some_and(routes_through_engine) {
            request.provider = "topics".into();
        }
        ports.complete(&request)
    };
    let plan = pick_coding_task_plan(ports, title, description, &deps, &run)?;
    if via_engine && plan.provider.as_deref() == Some("topics") {
        return Ok(TaskPlan { provider: None, ..plan });
    }
    Ok(plan)
}

fn snapshot_of(ports: &dyn RunPorts) -> Option<Snapshot> {
    coding::snapshot_from(&ports.provider_snapshot())
}

/// `resolveTaskProvider` of the dispatcher hooks.
pub fn resolve_task_provider(ports: &dyn RunPorts, model: Option<&str>, topics_routing: bool) -> Result<String> {
    coding::provider_for_model(model, snapshot_of(ports).as_ref(), topics_routing)
}

/// Whether an unconstrained Auto card can start on some runtime.
pub fn automatic_model_available(ports: &dyn RunPorts) -> bool {
    let snapshot = snapshot_of(ports);
    let held = |p: &str| ports.is_provider_held(p);
    !automatic_task_models(ports, snapshot.as_ref(), &ports.codex_models(), &held).is_empty()
        || snapshot.iter().flat_map(|s| &s.providers).any(|p| p.status == "loading" && !held(&p.name))
}

/// Must the card touch this machine's own files? `None`: no answer.
pub fn classify_local_files(ports: &dyn RunPorts, title: &str, description: Option<&str>) -> Option<bool> {
    let snapshot = snapshot_of(ports);
    let held = |p: &str| ports.is_provider_held(p);
    let pool: Vec<CodingModel> = automatic_task_models(ports, snapshot.as_ref(), &ports.codex_models(), &held)
        .into_iter()
        .filter(|m| !supported_efforts(m).is_empty())
        .collect();
    let judge = prefer(&pool.iter().collect::<Vec<_>>(), JUDGE)?;
    let efforts = supported_efforts(judge);
    let request = Completion {
        provider: judge.provider.clone(),
        model: judge.slug.clone(),
        prompt: String::new(),
        reasoning_effort: efforts.iter().find(|e| **e == "low").or(efforts.first()).map(|e| e.to_string()),
        purpose: "task-plan",
        timeout_ms: None,
        isolated: false,
    };
    ports.local_files_verdict(title, description, &request)
}

/// `pickAutoModel` of the dispatcher hooks. `avoid_provider` just left this
/// card empty: skipped for this pick unless nothing else is ready.
pub fn pick_auto_model(
    ports: &dyn RunPorts,
    title: &str,
    description: Option<&str>,
    selection: Option<&str>,
    effort: Option<&str>,
    topics_routing: bool,
    avoid_provider: Option<&str>,
) -> Result<TaskPlan> {
    let approaching = ports.claude_early_stop();
    let pick = |avoid: Option<&str>| {
        let held = |p: &str| ports.is_provider_held(p) || (ports.provider_hold_key(p) == "claude" && approaching) || avoid == Some(p);
        let options = PickOptions { selection, topics_routing, required_effort: effort.filter(|e| *e != "auto") };
        pick_automatic_task_model(ports, title, description, &options, snapshot_of(ports).as_ref(), &held)
    };
    match avoid_provider.filter(|p| !p.is_empty()) {
        None => pick(None),
        Some(avoid) => pick(Some(avoid)).or_else(|_| pick(None)),
    }
}

/// Whether a READY catalog lacks a model a card pinned.
pub fn pinned_model_missing(provider: &str, model: &str, snapshot: &Value) -> bool {
    let snapshot = coding::snapshot_from(snapshot);
    let Some(entry) = snapshot.as_ref().and_then(|s| coding::entry(s, provider)) else { return false };
    if entry.status != "ready" || !(provider == "codex" || is_claude_runtime(provider)) {
        return false;
    }
    !entry.models.iter().any(|m| m == model) && !entry.models.iter().any(|m| m == coding::native_model_id(model))
}
