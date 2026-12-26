//! `server/routes/heavy-slot.ts`: the machine-wide line of heavy commands.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use axum::body::Bytes;
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};
use tokio::time::Instant;
use topics_server_capacity::api::{heavy_slots_for, HeavySlotAnswer, HeavySlotBroker, HeavySlotConfig, HEAVY_SLOT_DEFAULTS};
use topics_server_capacity::js_compat::utf16_prefix;
use topics_server_capacity::ports::HeavySlotMachine;
use topics_server_core::{Ctx, Reply};

use super::host::Host;

/// How long a waiting acquire is held open, and how often it asks again.
const HOLD: Duration = Duration::from_millis(15_000);
const STEP: Duration = Duration::from_millis(400);

/// The one broker of the process.
pub(crate) struct HeavySlots<M: HeavySlotMachine = Host>(Mutex<HeavySlotBroker<M>>);

impl<M: HeavySlotMachine + Send + 'static> HeavySlots<M> {
    pub(super) fn new(machine: M) -> Self {
        let max_slots = heavy_slots_for(topics_server_fleet::machine::cpu::machine_cores());
        Self(Mutex::new(HeavySlotBroker::new(machine, HeavySlotConfig { max_slots, ..HEAVY_SLOT_DEFAULTS })))
    }

    /// Off the async threads: reading the pressure may run a command.
    async fn with<T: Send + 'static>(self: &Arc<Self>, f: impl FnOnce(&mut HeavySlotBroker<M>) -> T + Send + 'static) -> Option<T> {
        let slots = self.clone();
        tokio::task::spawn_blocking(move || f(&mut slots.0.lock().unwrap_or_else(PoisonError::into_inner))).await.ok()
    }
}

impl HeavySlots {
    /// The commands in line that said their pid, with their place. Blocking.
    pub(crate) fn waiting_pids(&self) -> Vec<(i64, usize)> {
        let status = self.0.lock().unwrap_or_else(PoisonError::into_inner).status();
        status.waiting.iter().enumerate().filter_map(|(i, w)| Some((w.pid?, i + 1))).collect()
    }
}

/// What an acquire asks, read from the body as Bun reads it.
#[derive(Debug, Clone, PartialEq)]
struct Ask {
    label: String,
    pid: Option<i64>,
    id: Option<String>,
}

/// `None` for the body `null`, on which Bun throws (500). An unreadable body is
/// an empty one.
fn ask(body: &[u8]) -> Option<Ask> {
    let body: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
    if body.is_null() {
        return None;
    }
    let text = |key: &str| body.get(key).and_then(Value::as_str);
    Some(Ask {
        label: text("label").map_or_else(|| "heavy".to_string(), |label| utf16_prefix(label, 200)),
        pid: body.get("pid").and_then(Value::as_f64).filter(|p| p.fract() == 0.0 && *p > 0.0).map(|p| p as i64),
        id: text("id").filter(|id| !id.is_empty()).map(str::to_string),
    })
}

fn failed() -> Response {
    Reply::error(500, "Internal Server Error")
}

/// Asks until granted or the hold is over, so a queued caller gets a slot
/// within one step of it freeing.
async fn hold<M: HeavySlotMachine + Send + 'static>(slots: Arc<HeavySlots<M>>, asked: Ask, hold: Duration, step: Duration) -> Option<HeavySlotAnswer> {
    let request = |slots: &Arc<HeavySlots<M>>, asked: Ask| {
        let slots = slots.clone();
        async move { slots.with(move |broker| broker.request(&asked.label, asked.pid, asked.id.as_deref())).await }
    };
    let mut answer = request(&slots, asked.clone()).await?;
    let until = Instant::now() + hold;
    while let HeavySlotAnswer::Waiting { id, .. } = &answer {
        if Instant::now() >= until {
            break;
        }
        let id = Some(id.clone());
        tokio::time::sleep(step).await;
        answer = request(&slots, Ask { id, ..asked.clone() }).await?;
    }
    Some(answer)
}

async fn acquire<M: HeavySlotMachine + Send + 'static>(slots: Arc<HeavySlots<M>>, body: Bytes) -> Response {
    let Some(asked) = ask(&body) else { return failed() };
    // Its own task: as in Bun, the hold goes on when the caller leaves.
    match tokio::spawn(hold(slots, asked, HOLD, STEP)).await {
        Ok(Some(answer)) => Reply::json(answer),
        _ => failed(),
    }
}

/// `renew` and `release`: `{ ok }`, false without an id.
async fn on_lease<M: HeavySlotMachine + Send + 'static>(
    slots: Arc<HeavySlots<M>>,
    body: Bytes,
    act: fn(&mut HeavySlotBroker<M>, &str) -> bool,
) -> Response {
    let Some(asked) = ask(&body) else { return failed() };
    let ok = match asked.id {
        Some(id) => slots.with(move |broker| act(broker, &id)).await,
        None => Some(false),
    };
    ok.map_or_else(failed, |ok| Reply::json(json!({ "ok": ok })))
}

async fn status<M: HeavySlotMachine + Send + 'static>(slots: Arc<HeavySlots<M>>) -> Response {
    slots.with(|broker| broker.status()).await.map_or_else(failed, Reply::json)
}

pub(super) fn router(slots: Arc<HeavySlots>) -> Router<Ctx> {
    let (read, take, keep, free) = (slots.clone(), slots.clone(), slots.clone(), slots);
    Router::new()
        .route("/api/heavy-slot", get(move || status(read.clone())))
        .route("/api/heavy-slot/acquire", post(move |body: Bytes| acquire(take.clone(), body)))
        .route("/api/heavy-slot/renew", post(move |body: Bytes| on_lease(keep.clone(), body, HeavySlotBroker::renew)))
        .route("/api/heavy-slot/release", post(move |body: Bytes| on_lease(free.clone(), body, HeavySlotBroker::release)))
}

#[cfg(test)]
mod tests {
    use topics_server_capacity::api::HeavyPressure;

    use super::*;

    struct Idle;

    impl HeavySlotMachine for Idle {
        fn now_ms(&self) -> i64 {
            1_000
        }
        fn pressure(&self) -> HeavyPressure {
            HeavyPressure { available_mem_gb: Some(1.0), cpu_pct: None, load_per_core: None }
        }
        fn alive(&self, _pid: i64) -> bool {
            true
        }
    }

    fn run<T>(job: impl std::future::Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread().enable_time().build().expect("runtime").block_on(job)
    }

    async fn text(response: Response) -> (u16, Value) {
        let status = response.status().as_u16();
        let body = axum::body::to_bytes(response.into_body(), 65_536).await.expect("body");
        (status, serde_json::from_slice(&body).expect("json"))
    }

    #[test]
    fn a_body_is_read_as_bun_reads_it() {
        let empty = Ask { label: "heavy".into(), pid: None, id: None };
        for body in ["", "not json", "3", "[]", r#"{"label":7,"pid":1.5,"id":""}"#, r#"{"pid":-2}"#] {
            assert_eq!(ask(body.as_bytes()), Some(empty.clone()), "{body}");
        }
        assert_eq!(ask(b"null"), None);
        let long = json!({ "label": "x".repeat(300), "pid": 42, "id": "h1" }).to_string();
        let asked = ask(long.as_bytes()).expect("asked");
        assert_eq!((asked.label.len(), asked.pid, asked.id.as_deref()), (200, Some(42), Some("h1")));
    }

    #[test]
    fn a_slot_is_taken_kept_and_given_back() {
        run(async {
            // Under the critical memory nothing is granted: the hold ends waiting.
            let slots = Arc::new(HeavySlots::new(Idle));
            let asked = ask(br#"{"label":"a","id":"h1"}"#).expect("asked");
            let answer = hold(slots.clone(), asked, Duration::from_millis(20), Duration::from_millis(5)).await;
            assert!(matches!(answer, Some(HeavySlotAnswer::Waiting { position: 1, .. })), "{answer:?}");
            let (_, seen) = text(status(slots.clone()).await).await;
            assert_eq!((seen["waiting"].as_array().map(Vec::len), seen["config"]["maxSlots"].to_string()), (Some(1), heavy_slots_for(topics_server_fleet::machine::cpu::machine_cores()).to_string()));
            let body = Bytes::from_static(br#"{"id":"h1"}"#);
            assert_eq!(text(on_lease(slots.clone(), body.clone(), HeavySlotBroker::renew).await).await, (200, json!({ "ok": false })));
            assert_eq!(text(on_lease(slots.clone(), body, HeavySlotBroker::release).await).await, (200, json!({ "ok": true })));
            let none = Bytes::from_static(b"{}");
            assert_eq!(text(on_lease(slots, none, HeavySlotBroker::release).await).await, (200, json!({ "ok": false })));
        });
    }

    #[test]
    fn places_follow_the_cores_and_a_loaded_machine_admits_nobody() {
        assert_eq!([1, 6, 12, 48].map(heavy_slots_for), [2.0, 2.0, 4.0, 16.0]);
        let loaded = HeavyPressure { load_per_core: Some(1.9), ..HeavyPressure::UNMEASURED };
        let refused = topics_server_capacity::api::admits(0, loaded, &HEAVY_SLOT_DEFAULTS, 0);
        assert_eq!((refused.ok, refused.reason.as_str()), (false, "load high (1.9 per core)"));
        assert!(topics_server_capacity::api::admits(0, HeavyPressure::UNMEASURED, &HEAVY_SLOT_DEFAULTS, 0).ok);
    }
}
