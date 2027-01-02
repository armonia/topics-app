//! The paid reader of a delivery a free model wrote (`free-gate.ts`): the model the person chose
//! for the reviews reads the diff. Two refusals give the card back to a paid model.

use topics_server_agents_around::api::{billed_free_gate_verdict, gate_free_delivery, FreeGateTask, FreeGateVerdict};
use topics_server_agents_around::ports::{FreeGateBoard, PaidRuntimes};
use topics_server_agents_around::shared_ports::SharedRules;
use topics_server_landing::ports::{timeouts, Command, Runner};
use topics_server_providers::registry::Registry;
use topics_server_providers::{ChatMessage, ChatRole, CompletionOptions, Provider};
use topics_server_shared::server::provider_hold::ProviderHolds;
use topics_server_shared::shared::free_models::is_free_task_model;

use super::*;

/// The row of a round nobody read.
pub(in crate::wire::landing) fn unread(why: String) -> CheckRun {
    CheckRun { name: "paid verifier".into(), cmd: "free-gate".into(), not_measured: true, tail: why, code: Some(1), ..Default::default() }
}

/// Reads the delivery of a free model's card and adds its row. `true`: it goes to review.
///
/// The reader is the model the person chose for the reviews, never one picked here: who uses only
/// free models must not find a bill. With none chosen, or none that answers, nobody judged the
/// work: the card enters review as a question for the person, unmeasured, so it never lands alone.
pub(in crate::wire::landing) fn read_delivery(host: &Host, task_id: &str, project_id: &str, cwd: &str, runs: &mut Vec<CheckRun>) -> bool {
    let Some(card) = FlowCards::get(host, task_id, None) else {
        runs.push(unread("the card could not be read".into()));
        return false;
    };
    let words = |key: &str| card.task[key].as_str().map(str::to_string);
    let task = FreeGateTask { id: task_id.into(), text: words("text").unwrap_or_default(), description: words("description"), model: words("model") };
    let reader = PaidReader { host, readers: chosen_readers(host, project_id) };
    let read = if reader.readers.is_empty() { Ok(None) } else { billed_free_gate_verdict(&reader, cwd, &task.text, task.description.as_deref()) };
    let Some(verdict) = read.unwrap_or_else(|error| {
        eprintln!("[free-gate] {task_id}: {error}");
        None
    }) else {
        let why = if reader.readers.is_empty() { "nelle impostazioni della board non c'è un modello per le revisioni" } else { "il modello scelto per le revisioni non ha risposto" }; // allow-italian: question shown on the card
        return left_to_person(host, task_id, project_id, why, runs);
    };
    let thread: Vec<Option<String>> = card.comments.iter().map(|c| c["content"].as_str().map(str::to_string)).collect();
    let verify = |_: &str, _: &str, _: &str, _: Option<&str>| -> Result<Option<FreeGateVerdict>, String> { Ok(Some(verdict.clone())) };
    let mut rows = Vec::new();
    let passed = gate_free_delivery(Some((&task, &thread)), cwd, &mut rows, &SharedRules, &reader, &verify);
    runs.extend(rows.into_iter().map(|row| CheckRun {
        name: row.name.into(),
        cmd: row.cmd.into(),
        ok: row.ok,
        code: Some(row.code.into()),
        ms: i64::try_from(row.ms).unwrap_or(i64::MAX),
        tail: row.tail,
        ..Default::default()
    }));
    passed.unwrap_or_else(|error| {
        runs.push(unread(error));
        false
    })
}

fn left_to_person(host: &Host, task_id: &str, project_id: &str, why: &str, runs: &mut Vec<CheckRun>) -> bool {
    runs.push(unread(why.into()));
    let ask = format!("Questo lavoro l'ha scritto un modello gratuito e nessun modello a pagamento l'ha riletto: {why}. Lo guardi tu?"); // allow-italian: question shown on the card
    let asked: Result<UpdateArgs, String> = reshape!(json!({
        "taskId": task_id, "actor": "human", "by": "system", "projectId": project_id, "patch": { "humanAsk": ask, "humanAskClass": "decision" },
    }));
    match asked.and_then(|args| host.change(move |svc| svc.update(&args).map(drop))) {
        Ok(()) => true,
        // A card nobody is asked about would sit in review with no reason: it goes back.
        Err(error) => {
            eprintln!("[free-gate] {task_id} not handed to a person: {error}");
            false
        }
    }
}

/// The models the person set for the reviews, in their order, with the runtime of each. Reviews
/// run on the Claude CLI unless the id names another runtime. A free one does not judge a free one.
fn chosen_readers(host: &Host, project_id: &str) -> Vec<(String, Option<String>)> {
    let chosen = FlowCards::workflow_rules(host, project_id).map(|rules| rules.reviewer_models).unwrap_or_default();
    let ids = [chosen.primary, chosen.fallback].into_iter().flatten().filter(|id| !id.is_empty() && !is_free_task_model(Some(id.as_str())));
    ids.map(|id| match id.split_once(':') {
        Some((provider, model)) => (provider.to_string(), Some(model.to_string())),
        None => ("claude-code".to_string(), Some(id)),
    })
    .collect()
}

struct PaidReader<'a> {
    host: &'a Host,
    readers: Vec<(String, Option<String>)>,
}

impl PaidReader<'_> {
    fn provider(&self, name: &str) -> Option<Arc<dyn Provider>> {
        self.host.find::<Registry>()?.try_get(Some(name))
    }
}

impl FreeGateBoard for PaidReader<'_> {
    fn add_comment(&self, task_id: &str, content: &str) -> Result<(), String> {
        let args: AddCommentArgs = reshape!(json!({ "taskId": task_id, "author": "system", "kind": "comment", "content": content }))?;
        self.host.change(move |svc| svc.add_comment(&args).map(drop))
    }
    fn set_model(&self, task_id: &str, model: Option<&str>) -> Result<(), String> {
        let args: UpdateArgs = reshape!(json!({ "taskId": task_id, "actor": "agent", "by": "system", "patch": { "model": model } }))?;
        self.host.change(move |svc| svc.update(&args).map(drop))
    }
}

impl PaidRuntimes for PaidReader<'_> {
    fn diff(&self, cwd: &str) -> Result<String, String> {
        let range = format!("{}...HEAD", trees::published_main_ref(Path::new(cwd)));
        let argv = ["git", "-C", cwd, "diff", "--no-ext-diff", &range];
        let out = self.host.desk()?.runner().run(&Command { argv: &argv, timeout: timeouts::QUERY, ..Command::default() });
        if out.code == 0 { Ok(out.stdout) } else { Err(format!("the diff could not be read: {}", out.stderr.trim())) }
    }
    fn billed_verifiers(&self) -> Vec<(String, Option<String>)> {
        self.readers.clone()
    }
    fn is_held(&self, provider: &str) -> bool {
        self.host.find::<ProviderHolds>().is_some_and(|holds| holds.is_provider_held(provider, holds.now()))
    }
    fn is_connected(&self, provider: &str) -> bool {
        self.provider(provider).is_some_and(|p| p.connected())
    }
    fn complete(&self, provider: &str, model: Option<&str>, prompt: &str, timeout_ms: u64) -> Result<String, String> {
        let provider = self.provider(provider).ok_or("not registered")?;
        let options = CompletionOptions {
            model: model.map(str::to_string),
            purpose: Some("goal-judge".into()),
            timeout_ms: Some(timeout_ms),
            isolated: Some(true),
            ..Default::default()
        };
        let message = ChatMessage { role: ChatRole::User, content: prompt.to_string() };
        let answer = self.host.wait(async move { provider.complete(vec![message], options).await })?.map_err(|e| e.to_string())?;
        answer.error.map_or(Ok(answer.content), Err)
    }
}
