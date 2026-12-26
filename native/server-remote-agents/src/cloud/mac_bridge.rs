//! The Mac bridge as the cloud node holds it (`boot/mac-bridge-wiring.ts`): the
//! rules are `server-agents-around`'s, this is the object between them and the
//! node. Built only while `TOPICS_MAC_BRIDGE=1`.
//!
//! Not here: the live reads through the relay (option B of the TypeScript). A
//! shot needs a [`Shooter`]; the one of the server refuses, and says so.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

use async_trait::async_trait;
use topics_server_agents_around::ports::Shooter;
use topics_server_agents_around::services::mac_bridge::{
    audit_note, bridge_config, bridge_instructions, build_pack, issue_card_token, ActionResult as Answer, AuditLine, BridgeActions,
    BridgeConfig, BridgeOptions, BridgeRequest as Asked, REPO_READ_DIRS,
};

use super::node::{ActionResult, BridgeLaunch, BridgeRequest, CloudBridge};
use super::session_prompt::CreateRunBody;
use super::Clock;

pub struct MacBridgeDeps {
    /// The process environment: the switch is read from it.
    pub env: HashMap<String, String>,
    pub home: String,
    /// Where the shots are written.
    pub out_dir: PathBuf,
    pub repo_path_of_task: Arc<dyn Fn(&str) -> Option<PathBuf> + Send + Sync>,
    pub shooter: Arc<dyn Shooter + Send + Sync>,
    pub now: Clock,
}

pub struct MacBridge {
    cfg: BridgeConfig,
    actions: Mutex<BridgeActions>,
    /// Cards with a live cloud run: a token outlives nothing else.
    live: Mutex<HashSet<String>>,
    deps: MacBridgeDeps,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn log(a: &AuditLine) {
    let why = a.reason.as_deref().map(|r| format!(" ({r})")).unwrap_or_default();
    eprintln!("[mac-bridge] {} {} {} {}{why}", a.card_id, a.action, a.target, a.bytes);
}

impl MacBridge {
    /// `None` while the bridge is off.
    pub fn new(deps: MacBridgeDeps) -> Result<Option<Self>, String> {
        let config = || bridge_config(BridgeOptions { env: &deps.env, home: &deps.home, extra_roots: &[], secret: None });
        let cfg = config()?;
        if !cfg.enabled {
            return Ok(None);
        }
        std::fs::create_dir_all(&deps.out_dir).map_err(|e| e.to_string())?;
        // The executor signs nothing of its own: it verifies with the same key.
        let actions = Mutex::new(BridgeActions::new(
            bridge_config(BridgeOptions { env: &deps.env, home: &deps.home, extra_roots: &[], secret: Some(cfg.secret.clone()) })?,
            &deps.out_dir.to_string_lossy(),
        ));
        Ok(Some(Self { cfg, actions, live: Mutex::default(), deps }))
    }
}

#[async_trait]
impl CloudBridge for MacBridge {
    fn launch(&self, body: &CreateRunBody) -> BridgeLaunch {
        let card = body.origin_task_id.as_str();
        lock(&self.live).insert(card.to_string());
        let roots: Vec<String> = (self.deps.repo_path_of_task)(card)
            .map(|repo| REPO_READ_DIRS.iter().map(|dir| repo.join(dir).to_string_lossy().into_owned()).collect())
            .unwrap_or_default();
        let mut notes = Vec::new();
        let pack = build_pack(&self.cfg, card, Some(&body.text), body.description.as_deref(), &mut |a| notes.push(audit_note(&a)), &roots)
            .unwrap_or_else(|e| {
                eprintln!("[mac-bridge] {card}: the files of the card could not be read: {e}");
                String::new()
            });
        let token = issue_card_token(&self.cfg, card, (self.deps.now)() as f64, None);
        let section = [pack, bridge_instructions(&token)].into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join("\n\n");
        BridgeLaunch { section, notes }
    }

    async fn act(&self, task_id: &str, request: &BridgeRequest) -> ActionResult {
        let asked = Asked { token: request.token.clone(), url: request.url.clone() };
        let live = lock(&self.live).clone();
        let answer = lock(&self.actions).handle(task_id, &asked, (self.deps.now)() as f64, &|card| live.contains(card), self.deps.shooter.as_ref(), &mut |a| log(&a));
        match answer {
            Answer::Shot { media, note } => ActionResult { status: 200, media: Some(media), note },
            Answer::Refused { status, note } => ActionResult { status, media: None, note },
        }
    }

    fn owns_media(&self, path: &str) -> bool {
        lock(&self.actions).owns_media(path)
    }

    fn end(&self, task_id: &str) {
        lock(&self.live).remove(task_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct NoShot;

    impl Shooter for NoShot {
        fn shoot(&self, _: &str, _: &std::path::Path) -> Result<(), String> {
            Err("no browser".into())
        }
    }

    fn deps(on: bool) -> MacBridgeDeps {
        let dir = std::env::temp_dir().join(format!("mac-bridge-{}", std::process::id()));
        MacBridgeDeps {
            env: [("TOPICS_MAC_BRIDGE".to_string(), if on { "1" } else { "0" }.to_string())].into(),
            home: dir.to_string_lossy().into_owned(),
            out_dir: dir.join("out"),
            repo_path_of_task: Arc::new(|_| None),
            shooter: Arc::new(NoShot),
            now: Arc::new(|| 1_000),
        }
    }

    #[tokio::test]
    async fn a_token_lives_as_long_as_its_run_and_a_shot_without_a_browser_is_refused() {
        assert!(MacBridge::new(deps(false)).unwrap().is_none());
        let bridge = MacBridge::new(deps(true)).unwrap().unwrap();
        let body: CreateRunBody = serde_json::from_value(serde_json::json!({ "originTaskId": "card-1", "originUrl": "", "text": "a card" })).unwrap();
        let section = bridge.launch(&body).section;
        let token = section.split("token=").nth(1).unwrap().split_whitespace().next().unwrap().to_string();
        let ask = BridgeRequest { action: "screenshot".into(), token, url: "https://example.com/".into() };
        let answer = bridge.act("card-1", &ask).await;
        assert_eq!((answer.status, answer.media), (500, None));
        assert!(answer.note.contains("no browser"));
        bridge.end("card-1");
        assert_eq!(bridge.act("card-1", &ask).await.status, 401);
    }
}
