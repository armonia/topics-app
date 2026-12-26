//! The engine's model catalog (`model-catalog.ts`): a tested hand list, plus
//! the releases Anthropic's `/v1/models` lists that are newer than it.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::{BoxFuture, FutureExt, Shared};
use serde_json::{json, Value};
use topics_server_core::js;

use super::auth::{http_client, lock, Auth};
use super::base_url::base_url;
use super::cli_user_agent::CliUserAgent;
use super::env::Env;
use crate::ports::ClaudeModels;

/// The tested floor of the catalog; each id was probed on the OAuth endpoint.
/// A requested model missing from the catalog silently runs on another one.
pub const TESTED_MODELS: &[&str] = &[
    "claude-opus-5-6[1m]",
    "claude-opus-5-6",
    "claude-opus-5-5[1m]",
    "claude-opus-5-5",
    "claude-opus-5[1m]",
    "claude-opus-5",
    "claude-sonnet-5-6[1m]",
    "claude-sonnet-5-6",
    "claude-sonnet-5-5[1m]",
    "claude-sonnet-5-5",
    "claude-sonnet-5",
    "claude-fable-5-2",
    "claude-fable-5-1",
    "claude-fable-5",
    "claude-opus-4-8[1m]",
    "claude-opus-4-8",
    "claude-opus-4-6",
    "claude-sonnet-4-6",
    "claude-haiku-5-5",
    "claude-haiku-4-5-20251001",
];

const LIVE_TTL_MS: i64 = 6 * 60 * 60_000;
const RETRY_AFTER_FAILURE_MS: i64 = 10 * 60_000;
const FETCH_TIMEOUT: Duration = Duration::from_secs(10);
const LONG: &str = "[1m]";

#[derive(Debug, Clone, PartialEq)]
pub struct LiveModel {
    pub id: String,
    pub created_at: Option<String>,
    pub max_input_tokens: Option<f64>,
}

impl LiveModel {
    pub fn to_json(&self) -> Value {
        json!({ "id": self.id, "createdAt": self.created_at, "maxInputTokens": self.max_input_tokens.map(super::env::number_value) })
    }
}

/// `splitLongWindow`: the bare name, and whether the long window was asked.
fn split_long(id: &str) -> (&str, bool) {
    id.strip_suffix(LONG).map_or((id, false), |bare| (bare, true))
}

/// Active rows of a `/v1/models` body; `None` when the shape is not that.
pub fn models_from_body(body: &Value) -> Option<Vec<LiveModel>> {
    let rows = body.get("data")?.as_array()?;
    let mut models = Vec::new();
    for row in rows {
        let text = |key: &str| row.get(key).and_then(Value::as_str);
        let Some(id) = text("id").map(str::trim).filter(|id| !id.is_empty()) else { continue };
        let retired = matches!(text("lifecycle"), Some("deprecated" | "retired"));
        if retired || text("deprecated_at").is_some_and(|d| !d.is_empty()) {
            continue;
        }
        models.push(LiveModel {
            id: id.to_string(),
            created_at: text("created_at").map(str::to_string),
            max_input_tokens: row.get("max_input_tokens").and_then(Value::as_f64).filter(|n| *n > 0.0),
        });
    }
    Some(models)
}

/// The hand list plus each live release newer than the newest hand id of its
/// family, with a `[1m]` sibling when that id has one.
pub fn merge_catalog(ids: &dyn ClaudeModels, fixed: &[String], live: &[String]) -> Vec<String> {
    let mut newest: HashMap<String, (u32, bool)> = HashMap::new();
    for id in fixed {
        let Some((family, rank)) = ids.parse(id) else { continue };
        let long = split_long(id).1;
        let entry = newest.entry(family).or_insert((rank, long));
        if rank > entry.0 {
            *entry = (rank, long);
        } else if rank == entry.0 && long {
            entry.1 = true;
        }
    }
    let mut releases: Vec<(&String, u32, bool)> = live
        .iter()
        .filter_map(|id| {
            let (family, rank) = ids.parse(id)?;
            let (top, long) = *newest.get(&family)?;
            (rank > top).then_some((id, rank, long))
        })
        .collect();
    releases.sort_by_key(|release| std::cmp::Reverse(release.1));
    let mut added: Vec<String> = Vec::new();
    for (id, _, long) in releases {
        if added.contains(id) {
            continue;
        }
        if long {
            added.push(format!("{id}{LONG}"));
        }
        added.push(id.clone());
    }
    added.extend(fixed.iter().cloned());
    added
}

/// The declared input window of each model that is not a `[1m]` id.
pub fn declared_windows(ids: &dyn ClaudeModels, models: &[String], rows: &[LiveModel]) -> Vec<(String, f64)> {
    let mut out: Vec<(String, f64)> = Vec::new();
    for model in models.iter().filter(|m| !split_long(m).1) {
        let row = rows.iter().find(|r| r.id == *model).or_else(|| {
            let parsed = ids.parse(model)?;
            rows.iter().find(|r| ids.parse(&r.id).as_ref() == Some(&parsed))
        });
        if let Some(window) = row.and_then(|r| r.max_input_tokens) {
            out.retain(|(m, _)| m != model);
            out.push((model.clone(), window));
        }
    }
    out
}

fn newest_served(ids: &dyn ClaudeModels, family: &str, catalog: &[String], long: bool) -> Option<String> {
    let mut best: Option<(&String, u32)> = None;
    for id in catalog {
        let Some((f, rank)) = ids.parse(id) else { continue };
        if f == family && !split_long(id).1 && best.is_none_or(|b| rank > b.1) {
            best = Some((id, rank));
        }
    }
    let id = best?.0;
    let sibling = format!("{id}{LONG}");
    Some(if long && catalog.contains(&sibling) { sibling } else { id.clone() })
}

#[derive(Default)]
struct State {
    cache: Option<(Vec<LiveModel>, i64)>,
    last_failure_at: i64,
    inflight: Option<Refresh>,
    warned: HashSet<String>,
}

type Refresh = Shared<BoxFuture<'static, Option<Vec<LiveModel>>>>;

struct Inner {
    env: Env,
    ids: Arc<dyn ClaudeModels>,
    auth: Auth,
    user_agent: Arc<CliUserAgent>,
    state: Mutex<State>,
}

#[derive(Clone)]
pub struct ModelCatalog {
    inner: Arc<Inner>,
}

impl ModelCatalog {
    pub fn new(env: Env, ids: Arc<dyn ClaudeModels>, auth: Auth, user_agent: Arc<CliUserAgent>) -> Self {
        Self { inner: Arc::new(Inner { env, ids, auth, user_agent, state: Mutex::default() }) }
    }

    async fn fetch(&self) -> Result<Option<Vec<LiveModel>>, String> {
        let Ok(Some(token)) = self.inner.auth.access_token().await else { return Ok(None) };
        let url = format!("{}/v1/models?limit=1000", base_url(&self.inner.env));
        let res = http_client(&url)
            .get(&url)
            .header("authorization", format!("Bearer {token}"))
            .header("anthropic-version", "2023-06-01")
            .header("anthropic-beta", "oauth-2025-04-20")
            .header("user-agent", self.inner.user_agent.value())
            .timeout(FETCH_TIMEOUT)
            .send()
            .await
            .map_err(|e| e.without_url().to_string())?;
        if !res.status().is_success() {
            return Err(format!("GET /v1/models answered {}", res.status().as_u16()));
        }
        let body: Value = res.json().await.map_err(|e| e.without_url().to_string())?;
        models_from_body(&body).map(Some).ok_or_else(|| "GET /v1/models: unexpected body".into())
    }

    fn refresh(&self) -> Refresh {
        let mut state = lock(&self.inner.state);
        if let Some(running) = &state.inflight {
            return running.clone();
        }
        let this = self.clone();
        let task = tokio::spawn(async move {
            let result = this.fetch().await;
            let mut state = lock(&this.inner.state);
            state.inflight = None;
            match result {
                Ok(models) => {
                    if let Some(models) = &models {
                        state.cache = Some((models.clone(), js::now_ms()));
                    }
                    models
                }
                Err(why) => {
                    state.last_failure_at = js::now_ms();
                    eprintln!("[native] model list unavailable, using the tested list: {why}");
                    None
                }
            }
        });
        let refresh = async move { task.await.ok().flatten() }.boxed().shared();
        state.inflight = Some(refresh.clone());
        refresh
    }

    /// The live rows: the first call waits, later ones refresh in the
    /// background. Never calls out under `NODE_ENV=test`.
    pub async fn live_models(&self) -> Vec<LiveModel> {
        if self.inner.env.var("NODE_ENV").as_deref() != Some("test") {
            let now = js::now_ms();
            let (fresh, cached, may_ask) = {
                let state = lock(&self.inner.state);
                let fresh = state.cache.as_ref().is_some_and(|c| now - c.1 < LIVE_TTL_MS);
                (fresh, state.cache.is_some(), now - state.last_failure_at >= RETRY_AFTER_FAILURE_MS)
            };
            if !fresh && may_ask {
                if !cached {
                    return self.refresh().await.unwrap_or_default();
                }
                drop(self.refresh());
            }
        }
        self.cached_live_models()
    }

    pub async fn live_model_ids(&self) -> Vec<String> {
        self.live_models().await.into_iter().map(|m| m.id).collect()
    }

    pub fn cached_live_models(&self) -> Vec<LiveModel> {
        lock(&self.inner.state).cache.as_ref().map(|c| c.0.clone()).unwrap_or_default()
    }

    fn cached_ids(&self) -> Vec<String> {
        self.cached_live_models().into_iter().map(|m| m.id).collect()
    }

    /// `nativeCatalog`; `live` defaults to the cached list.
    pub fn native_catalog(&self, live: Option<&[String]>) -> Vec<String> {
        let fixed: Vec<String> = TESTED_MODELS.iter().map(|m| m.to_string()).collect();
        let cached;
        let live = match live {
            Some(live) => live,
            None => {
                cached = self.cached_ids();
                &cached
            }
        };
        merge_catalog(self.inner.ids.as_ref(), &fixed, live)
    }

    pub fn declared_windows(&self, models: &[String], rows: &[LiveModel]) -> Vec<(String, f64)> {
        declared_windows(self.inner.ids.as_ref(), models, rows)
    }

    /// The id a turn sends for `requested`: aliases and unserved ids go to the
    /// newest served id of the SAME family, never to another tier.
    pub fn served_model_id(&self, requested: &str, catalog: Option<&[String]>, live: Option<&[String]>) -> String {
        let ids = self.inner.ids.as_ref();
        let catalog = catalog.map_or_else(|| self.native_catalog(None), <[String]>::to_vec);
        let live = live.map_or_else(|| self.cached_ids(), <[String]>::to_vec);
        let raw = requested.trim();
        let lower = raw.to_lowercase();
        let (alias, alias_long) = split_long(&lower);
        if matches!(alias, "opus" | "sonnet" | "haiku" | "fable") {
            return newest_served(ids, alias, &catalog, alias_long).unwrap_or_else(|| raw.to_string());
        }
        let (bare, long) = split_long(raw);
        if catalog.iter().any(|m| m == raw) || live.iter().any(|m| m == bare) {
            return raw.to_string();
        }
        let Some((family, _)) = ids.parse(raw) else { return raw.to_string() };
        let Some(resolved) = newest_served(ids, &family, &catalog, long) else { return raw.to_string() };
        if lock(&self.inner.state).warned.insert(raw.to_string()) {
            eprintln!("[native] model {raw} is not served: running {resolved}, the newest of the same family");
        }
        resolved
    }

    /// The newest id of `family` this engine serves, `CLAUDE_NEWEST` as floor.
    pub fn newest_claude_id(&self, family: &str) -> String {
        newest_served(self.inner.ids.as_ref(), family, &self.native_catalog(None), false)
            .or_else(|| self.inner.ids.newest_tested(family))
            .unwrap_or_else(|| family.to_string())
    }
}
