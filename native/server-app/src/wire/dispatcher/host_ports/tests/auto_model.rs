//! The model and effort of a card with no model of its own: the port asks the
//! classifier of a runtime, here a provider of the test (nothing is paid).

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::{json, Value};
use topics_server_dispatcher::ports::{HostPorts, PortError};
use topics_server_providers::registry::config::ProviderConfig;
use topics_server_providers::registry::ports::{DeclaredWindows, ProviderFactory, ProviderHolds, RegistrySettings};
use topics_server_providers::registry::snapshot::SnapshotManager;
use topics_server_providers::registry::Registry;
use topics_server_shared::server::provider_hold::{HoldRequest, ProviderHolds as Pauses};
use topics_server_shared::shared::provider_hold::PlanUsageWindow;
use topics_server_providers::{Capability, ChatMessage, CompletionOptions, CompletionResult, Handler, Provider, ProviderError, SendOptions, SendOutcome};

use super::super::super::DispatcherHost;
use super::{app, folder};

type Asked = Arc<Mutex<Vec<(String, CompletionOptions)>>>;

/// `claude-code` with the three current families, answering `answer` to every question.
#[derive(Clone)]
struct Fake {
    answer: Result<String, String>,
    asked: Asked,
}

#[async_trait]
impl Provider for Fake {
    fn name(&self) -> &str {
        "claude-code"
    }
    fn capabilities(&self) -> &[Capability] {
        &[]
    }
    fn connected(&self) -> bool {
        true
    }
    fn start(&self) {}
    async fn send_chat(&self, _: &str, _: &str, _: Handler, _: SendOptions) -> Result<SendOutcome, ProviderError> {
        Ok(SendOutcome::default())
    }
    async fn complete(&self, messages: Vec<ChatMessage>, options: CompletionOptions) -> Result<CompletionResult, ProviderError> {
        self.asked.lock().unwrap().push((messages[0].content.clone(), options));
        match &self.answer {
            Ok(content) => Ok(CompletionResult { content: content.clone(), ..Default::default() }),
            Err(why) => Err(ProviderError(why.clone())),
        }
    }
    async fn list_models(&self) -> Option<Result<Vec<String>, ProviderError>> {
        Some(Ok(["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6"].map(String::from).to_vec()))
    }
}

impl ProviderFactory for Fake {
    fn create(&self, _: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
        Ok(Arc::new(self.clone()))
    }
    fn update(&self, _: &Arc<dyn Provider>, _: &ProviderConfig) -> Result<(), String> {
        Ok(())
    }
}
impl RegistrySettings for Fake {
    fn ai_provider(&self) -> Option<String> {
        None
    }
    fn agent_runtime(&self) -> String {
        "cli".into()
    }
}
impl ProviderHolds for Fake {
    fn is_held(&self, _: &str) -> bool {
        false
    }
}
impl DeclaredWindows for Fake {
    fn publish(&self, _: &str, _: Option<&Value>) {}
}

/// The ports of a server whose only runtime is the fake one.
fn server(folder: &super::Folder, answer: Result<&str, &str>) -> (DispatcherHost, Asked) {
    // Leaked: the main runtime of the ports is set once per process.
    let server: &'static _ = Box::leak(Box::new(tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap()));
    let asked = Asked::default();
    let fake = Fake { answer: answer.map(String::from).map_err(String::from), asked: asked.clone() };
    let app = {
        let _entered = server.enter();
        let app = app(folder);
        let registry = Arc::new(Registry::new(Arc::new(fake.clone()), Arc::new(fake.clone()), Arc::new(fake.clone())));
        registry.register(&ProviderConfig::new("claude-code")).unwrap();
        let snapshot = SnapshotManager::new(registry.clone(), Arc::new(fake));
        app.services.swap(registry);
        app.services.swap(snapshot.clone());
        server.block_on(snapshot.refresh(None));
        super::super::set_main_runtime(server.handle().clone());
        app
    };
    (DispatcherHost { app }, asked)
}

/// What the engine gets for a card: awaited on a current-thread runtime, as it does.
fn ask(host: &DispatcherHost, options: Value) -> Result<Value, PortError> {
    let task = json!({ "id": "c1", "projectId": "b", "text": "Rename a label", "description": "One string." });
    let engine = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    engine.block_on(async { host.pick_auto_model(&task, None, options).expect("the classifier is wired").await })
}

fn pick(answer: Result<&str, &str>, options: Value) -> (Value, Vec<(String, CompletionOptions)>) {
    let folder = folder();
    let (host, asked) = server(&folder, answer);
    let picked = ask(&host, options).expect("a pick");
    let asked = asked.lock().unwrap().clone();
    (picked, asked)
}

/// @covers AGPT-01
#[test]
fn a_card_on_auto_gets_the_model_and_effort_the_cheapest_model_chose() {
    let answer = "```json\n{\"provider\":\"claude-code\",\"model\":\"claude-opus-5-6\",\"effort\":\"high\",\"weight\":\"heavy\"}\n```";
    let (picked, asked) = pick(Ok(answer), json!({ "effort": "auto" }));

    assert_eq!(picked, json!({ "model": "claude-opus-5-6", "provider": "claude-code", "effort": "high", "weight": "heavy" }));
    let [(prompt, options)] = &asked[..] else { panic!("one question") };
    assert_eq!((options.model.as_deref(), options.reasoning_effort.as_deref()), (Some("claude-haiku-5-5"), Some("low")));
    assert_eq!((options.purpose.as_deref(), options.isolated), (Some("task-plan"), Some(true)));
    assert!(prompt.contains("Rename a label") && !prompt.contains("The user fixed effort"), "{prompt}");
}

#[test]
fn a_fixed_effort_is_asked_for_and_kept() {
    let answer = "{\"model\":\"claude-sonnet-5-6\",\"effort\":\"xhigh\",\"weight\":\"light\"}";
    let (picked, asked) = pick(Ok(answer), json!({ "effort": "xhigh" }));

    assert_eq!((picked["model"].as_str(), picked["effort"].as_str()), (Some("claude-sonnet-5-6"), Some("xhigh")));
    assert!(asked[0].0.contains("The user fixed effort to xhigh"), "{}", asked[0].0);
}

/// @covers AGPT-02
/// A classifier that fails never leaves the card without a model: the workhorse, at medium.
#[test]
fn a_failed_classifier_falls_back_to_the_workhorse() {
    let (picked, _) = pick(Err("over its limit"), json!({ "effort": "auto", "avoidProvider": "claude-code" }));

    assert_eq!(picked, json!({ "model": "claude-sonnet-5-6", "provider": "claude-code", "effort": "medium", "weight": null }));
}

/// A paused provider is off the ballot, and the engine is told nothing is free.
#[test]
fn a_paused_claude_is_not_chosen() {
    let folder = folder();
    let (host, asked) = server(&folder, Ok("{}"));
    assert_eq!(host.automatic_model_available(), Some(true));
    let pauses = host.app.services.get::<Pauses>();
    pauses.set_provider_hold(HoldRequest { until_ms: pauses.now() + 60_000.0, window: "five_hour", reason: "limit", provider: Some("claude") }, pauses.now());

    assert_eq!(host.automatic_model_available(), Some(false));
    assert_eq!(ask(&host, json!({ "effort": "auto" })).unwrap_err().code.as_deref(), Some("task_model_unavailable"));
    assert!(asked.lock().unwrap().is_empty(), "nothing is asked of a paused runtime");
}

/// Close to the five-hour limit the pick stops early, before any pause.
#[test]
fn claude_near_its_limit_is_not_chosen() {
    let folder = folder();
    let (host, _) = server(&folder, Ok("{}"));
    let pauses = host.app.services.get::<Pauses>();
    let now = pauses.now();
    pauses.record_plan_usage(Some(PlanUsageWindow { utilization: 99.0, resets_at_ms: Some(now + 3_600_000.0) }), None, now);

    assert_eq!(ask(&host, json!({ "effort": "auto" })).unwrap_err().code.as_deref(), Some("task_model_unavailable"));
}

/// @covers KANBAN-LOCAL-FILES-01
/// A card kept here only for its words is judged by a model: no answer leaves the text rule.
#[test]
fn a_card_held_for_its_words_is_judged_by_a_model() {
    for (answer, verdict) in [(Ok("{\"touchesLocalFiles\": false}"), Some(false)), (Ok("{\"touchesLocalFiles\": true}"), Some(true)), (Err("over its limit"), None)] {
        let folder = folder();
        let (host, asked) = server(&folder, answer);
        let engine = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let said = engine.block_on(async { host.classify_local_files("The panel shows ~/.zshrc", None).expect("a judge is wired").await });
        assert_eq!(said.unwrap(), verdict);
        assert!(asked.lock().unwrap()[0].0.contains("~/.zshrc"));
    }
}

/// @covers KANBAN-RESERVE-ENGINE-01
/// jcode costs by use: it is a reserve only where a person wrote it in the order.
#[test]
fn jcode_is_a_reserve_only_when_a_person_chose_it() {
    let folder = folder();
    let (host, _) = server(&folder, Ok("{}"));
    let order = || host.fallback_order(&json!({ "projectId": "b" })).expect("an order");
    assert_eq!(order(), ["claude", "codex"]);
    super::sql(&host.app, "INSERT INTO board_settings (project_id, max_agents, dispatch_fallback_order) VALUES ('b', 1, 'codex,jcode');");
    assert_eq!(order(), ["codex", "jcode"]);
    assert_eq!(host.engine_model_is_free("jcode"), Some(false), "no free endpoint on this server");
}
