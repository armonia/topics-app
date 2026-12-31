//! `server/notices/test-notice.ts`: a notice that really goes to the channels
//! chosen for a type, with what each one answered.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::oneshot;

use super::routing::{route_notice, NoticePreference};
use super::types::{NoticeDeviceChannel, NoticeType};
use crate::api::{DeliverySummary, OutgoingPushPayload};

const ANSWER_WAIT: Duration = Duration::from_millis(4_000);
const WINDOW_MS: i64 = 60_000;
/// One round of the five types, and one more.
const TESTS_PER_WINDOW: usize = 6;
const WINDOW_OUTCOMES: [&str; 5] = ["delivered", "denied", "failed", "off", "do_not_disturb"];
const TITLE: &str = "Avviso di prova"; // allow-italian: push text, product default language
const BODY: &str = "Se lo leggi, questo canale funziona."; // allow-italian: push text, product default language

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct NoticeTestResult {
    pub mac: String,
    pub phone: String,
    pub sound: String,
}

#[derive(Debug)]
pub struct WindowAnswer {
    pub banner: String,
    pub sound: String,
}

pub struct TooMany {
    pub retry_after_ms: i64,
}

/// What a test needs for one person.
pub struct Test<'a> {
    pub person_id: &'a str,
    pub notice: NoticeType,
    /// The one channel to try: the other answers `off`, and nothing leaves for it.
    pub only: Option<NoticeDeviceChannel>,
    pub preference: NoticePreference,
    pub now_ms: i64,
    pub device_zone: &'a str,
}

pub struct NoticeTester {
    waiting: Mutex<HashMap<String, (String, oneshot::Sender<WindowAnswer>)>>,
    recent: Mutex<HashMap<String, Vec<i64>>>,
    answer_wait: Duration,
}

impl Default for NoticeTester {
    fn default() -> Self {
        Self::with_wait(ANSWER_WAIT)
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn push_outcome(sent: Result<DeliverySummary, String>) -> String {
    match sent {
        Ok(s) if s.delivered > 0 => "delivered",
        Ok(s) if s.failed > 0 => "failed",
        Ok(_) => "no_device",
        Err(_) => "failed",
    }
    .into()
}

fn new_id() -> String {
    let mut bytes = [0u8; 16];
    // No random bytes: the clock still tells two tests apart.
    if getrandom::fill(&mut bytes).is_err() {
        bytes = topics_server_core::js::now_ms().to_le_bytes().repeat(2).try_into().unwrap_or_default();
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

impl NoticeTester {
    pub fn with_wait(answer_wait: Duration) -> Self {
        Self { waiting: Mutex::default(), recent: Mutex::default(), answer_wait }
    }

    /// Milliseconds to wait before the next one, 0 when it may leave (and it is counted).
    fn take(&self, person_id: &str, now_ms: i64) -> i64 {
        let mut recent = lock(&self.recent);
        let kept = recent.entry(person_id.to_string()).or_default();
        kept.retain(|t| now_ms - t < WINDOW_MS);
        if kept.len() >= TESTS_PER_WINDOW {
            return WINDOW_MS - (now_ms - kept[0]);
        }
        kept.push(now_ms);
        0
    }

    /// `send_to_person` answers how many windows it reached; `push` sends to one channel of the person.
    pub async fn send<F>(
        &self,
        test: Test<'_>,
        send_to_person: impl Fn(&str, Value) -> usize,
        push: impl Fn(NoticeType, OutgoingPushPayload, NoticeDeviceChannel) -> F,
    ) -> Result<NoticeTestResult, TooMany>
    where
        F: Future<Output = Result<DeliverySummary, String>>,
    {
        let retry_after_ms = self.take(test.person_id, test.now_ms);
        if retry_after_ms > 0 {
            return Err(TooMany { retry_after_ms });
        }
        let mut route = route_notice(false, false, &test.preference, test.now_ms, test.device_zone).route;
        route.mac &= test.only != Some(NoticeDeviceChannel::Phone);
        route.phone &= test.only != Some(NoticeDeviceChannel::Mac);
        let payload = || OutgoingPushPayload { title: TITLE.into(), body: BODY.into(), tag: Some("notice-test".into()), url: Some("/".into()), ..Default::default() };
        let phone = async { if route.phone { push_outcome(push(test.notice, payload(), NoticeDeviceChannel::Phone).await) } else { "off".into() } };
        let mac_push = async { if route.mac { push_outcome(push(test.notice, payload(), NoticeDeviceChannel::Mac).await) } else { "off".into() } };
        let window = async {
            if !route.mac {
                return None;
            }
            let id = new_id();
            let (settle, answered) = oneshot::channel();
            lock(&self.waiting).insert(id.clone(), (test.person_id.to_string(), settle));
            let frame = json!({ "type": "notice:test", "id": id, "title": TITLE, "body": BODY, "sound": route.sound });
            let answer = if send_to_person(test.person_id, frame) == 0 { None } else { tokio::time::timeout(self.answer_wait, answered).await.ok().and_then(Result::ok) };
            lock(&self.waiting).remove(&id);
            answer
        };
        let (phone, mac_push, window) = tokio::join!(phone, mac_push, window);
        let (banner, heard) = match window {
            Some(a) => (Some(a.banner), Some(a.sound)),
            None => (None, None),
        };
        let mac = if mac_push == "delivered" { mac_push } else { banner.unwrap_or(mac_push) };
        let sound = if route.mac && route.sound.is_some() {
            heard.unwrap_or_else(|| "no_device".into())
        } else if !route.mac || !test.preference.sound.on {
            "off".into()
        } else {
            "quiet".into()
        };
        Ok(NoticeTestResult { mac, phone, sound })
    }

    /// A window's answer. False when nobody waits for it, or it is another person's test.
    pub fn answer(&self, person_id: &str, id: &str, banner: &Value, sound: &Value) -> bool {
        let outcome = |v: &Value| v.as_str().filter(|o| WINDOW_OUTCOMES.contains(o)).map(str::to_string);
        let (Some(banner), Some(sound)) = (outcome(banner), outcome(sound)) else { return false };
        let mut waiting = lock(&self.waiting);
        if waiting.get(id).is_none_or(|(owner, _)| owner != person_id) {
            return false;
        }
        waiting.remove(id).is_some_and(|(_, settle)| settle.send(WindowAnswer { banner, sound }).is_ok())
    }
}
