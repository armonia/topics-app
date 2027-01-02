//! The delivery of a free model, read by a paid one (a provider of the test: nothing is paid).

use async_trait::async_trait;
use topics_server_landing::ports::flow::{CheckRun, FlowChecks};
use topics_server_providers::registry::config::ProviderConfig;
use topics_server_providers::registry::ports::{DeclaredWindows, ProviderFactory, ProviderHolds, RegistrySettings};
use topics_server_providers::registry::Registry;
use topics_server_providers::{Capability, ChatMessage, CompletionOptions, CompletionResult, Handler, Provider, ProviderError, SendOptions, SendOutcome};

use super::*;

/// `claude-code`, which answers `answer` to every question.
#[derive(Clone, Default)]
struct Paid {
    answer: Arc<Mutex<String>>,
    asked: Arc<Mutex<Vec<(String, Option<String>)>>>,
}

#[async_trait]
impl Provider for Paid {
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
        self.asked.lock().unwrap().push((messages[0].content.clone(), options.model));
        Ok(CompletionResult { content: self.answer.lock().unwrap().clone(), ..Default::default() })
    }
    async fn list_models(&self) -> Option<Result<Vec<String>, ProviderError>> {
        None
    }
}

impl ProviderFactory for Paid {
    fn create(&self, _: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
        Ok(Arc::new(self.clone()))
    }
    fn update(&self, _: &Arc<dyn Provider>, _: &ProviderConfig) -> Result<(), String> {
        Ok(())
    }
}
impl RegistrySettings for Paid {
    fn ai_provider(&self) -> Option<String> {
        None
    }
    fn agent_runtime(&self) -> String {
        "cli".into()
    }
}
impl ProviderHolds for Paid {
    fn is_held(&self, _: &str) -> bool {
        false
    }
}
impl DeclaredWindows for Paid {
    fn publish(&self, _: &str, _: Option<&serde_json::Value>) {}
}

/// @covers FREE-01
#[tokio::test(flavor = "multi_thread")]
async fn a_free_models_delivery_passes_on_the_word_of_a_paid_reader() {
    let folder = Folder::new("free-gate");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    delivered_card(&app, &repo);
    git(&repo, &["switch", "-q", "topics/card"]);
    let paid = Paid::default();
    let registry = Arc::new(Registry::new(Arc::new(paid.clone()), Arc::new(paid.clone()), Arc::new(paid.clone())));
    registry.register(&ProviderConfig::new("claude-code")).unwrap();
    app.services.swap(registry);
    let desk = desk(&app);
    let cwd = repo.to_string_lossy().into_owned();
    let board = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
    let says = |answer: &str| {
        *paid.answer.lock().unwrap() = answer.into();
        let (desk, cwd, board) = (desk.clone(), cwd.clone(), board.clone());
        async move {
            let gate = move |desk: &LandingDesk| {
                let mut runs: Vec<CheckRun> = Vec::new();
                let passed = desk.flow_host().gate_free_delivery("t1", &board, &cwd, &mut runs);
                (passed, runs)
            };
            blocking(&desk, gate).await
        }
    };

    // A paid card is not this gate's business.
    assert_eq!(says("").await, (None, vec![]));
    sql(&app, "UPDATE tasks SET model = 'free-auto' WHERE id = 't1';".into());

    // Nobody chose a model for the reviews: none is asked, and the card is the person's, not refused.
    let ask = || value(&app, "SELECT human_ask || ' ' || human_ask_class FROM tasks WHERE id = 't1'");
    let (passed, runs) = says(r#"{"approve": true, "reason": "ok"}"#).await;
    assert_eq!((passed, runs.len(), runs[0].ok, runs[0].not_measured), (Some(true), 1, false, true), "{runs:?}");
    assert!(paid.asked.lock().unwrap().is_empty(), "a model nobody chose was paid");
    assert!(ask().is_some_and(|a| a.contains("nessun modello a pagamento") && a.ends_with("decision")), "{:?}", ask());

    sql(&app, r#"INSERT OR REPLACE INTO board_workflow_rules (scope, reviewer_models, updated_at) VALUES ('*', '{"primary":"claude-sonnet-9"}', 'x');"#.into());
    let (passed, runs) = says(r#"{"approve": true, "reason": "ok"}"#).await;
    assert_eq!((passed, runs.len(), runs[0].ok), (Some(true), 1, true), "{runs:?}");
    let (prompt, model) = paid.asked.lock().unwrap().remove(0);
    assert!(prompt.contains("+card"), "the reader gets the diff of the branch: {prompt}");
    assert_eq!(model.as_deref(), Some("claude-sonnet-9"));

    // Two refusals, and the next launch of the card is a paid one.
    let (passed, runs) = says(r#"{"approve": false, "reason": "manca metà"}"#).await;
    assert_eq!((passed, runs[0].ok), (Some(false), false));
    assert!(runs[0].tail.contains("manca metà"), "{}", runs[0].tail);
    let model = || app.ctx.db.read_blocking(|db| db.query_row("SELECT model FROM tasks WHERE id = 't1'", [], |r| r.get::<_, Option<String>>(0))).unwrap();
    assert_eq!(model().as_deref(), Some("free-auto"));
    assert_eq!(says(r#"{"approve": false, "reason": "manca metà"}"#).await.0, Some(false));
    assert_eq!(model(), None);

    // The chosen reader said nothing one can read: no refusal is counted.
    sql(&app, "UPDATE tasks SET model = 'free-auto', human_ask = NULL WHERE id = 't1';".into());
    assert_eq!(says("I am not sure").await.0, Some(true));
    assert!(ask().is_some_and(|a| a.contains("non ha risposto")), "{:?}", ask());
    assert_eq!(model().as_deref(), Some("free-auto"));
}
