//! `server/push-delivery.ts`: one signed, encrypted POST per device and one log
//! line per outcome.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use super::text;
use super::webpush::{request_details, PushRequest, VapidDetails};
use crate::api::DeliverySummary;

#[derive(Debug, Clone)]
pub struct DeliveryTarget {
    pub endpoint: String,
    pub keys_p256dh: String,
    pub keys_auth: String,
    /// The per-device JSON payload, already built.
    pub body: String,
    pub label: Option<String>,
}

#[derive(Debug, Clone)]
pub struct PushResponse {
    pub status: u16,
    pub text: String,
}

pub type SendFuture = Pin<Box<dyn Future<Output = Result<PushResponse, String>> + Send>>;

/// Sends one composed request.
pub trait PushTransport: Send + Sync {
    fn send(&self, request: PushRequest) -> SendFuture;
}

/// Scheme and host only: never the capability path.
fn push_host(endpoint: &str) -> String {
    match url::Url::parse(endpoint) {
        Ok(url) => {
            let host = url.host_str().unwrap_or("");
            url.port().map(|p| format!("{host}:{p}")).unwrap_or_else(|| host.to_string())
        }
        Err(_) => "invalid-endpoint".into(),
    }
}

fn one_line(s: &str) -> String {
    text::head(&s.split(text::is_js_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" "), 200)
}

/// Never fails: each failure is a log line and a count. `on_expired` removes the
/// subscription the push service declared gone (404, 410).
pub async fn deliver_push(
    targets: Vec<DeliveryTarget>,
    tag: &str,
    vapid: &VapidDetails,
    transport: Arc<dyn PushTransport>,
    now_s: i64,
    on_expired: &(dyn Fn(&str) + Send + Sync),
    log: &(dyn Fn(String) + Send + Sync),
) -> DeliverySummary {
    let mut summary = DeliverySummary::default();
    if targets.is_empty() {
        log(format!("[Push] not sent tag={tag}: no subscribed device (push_subscriptions has no deliverable row)"));
        return summary;
    }
    let total = targets.len();
    let mut sends = tokio::task::JoinSet::new();
    for target in targets {
        let label = target.label.as_deref().unwrap_or("unknown device");
        let who = format!("to={} via={}", serde_json::Value::from(label), push_host(&target.endpoint));
        match request_details(&target.endpoint, &target.keys_p256dh, &target.keys_auth, &target.body, vapid, now_s) {
            Ok(request) => {
                let sending = transport.send(request);
                sends.spawn(async move { (target.endpoint, who, sending.await) });
            }
            Err(error) => {
                summary.failed += 1;
                log(format!("[Push] FAILED tag={tag} {who} error={}", one_line(&error)));
            }
        }
    }
    while let Some(done) = sends.join_next().await {
        let Ok((endpoint, who, answer)) = done else {
            summary.failed += 1;
            log(format!("[Push] FAILED tag={tag} error=the send stopped"));
            continue;
        };
        match answer {
            Err(error) => {
                summary.failed += 1;
                log(format!("[Push] FAILED tag={tag} {who} error={}", one_line(&error)));
            }
            Ok(r) if (200..300).contains(&r.status) => {
                summary.delivered += 1;
                log(format!("[Push] delivered tag={tag} {who} status={}", r.status));
            }
            Ok(r) if r.status == 404 || r.status == 410 => {
                on_expired(&endpoint);
                summary.expired.push(endpoint);
                log(format!("[Push] expired tag={tag} {who} status={}: subscription removed, the device must subscribe again", r.status));
            }
            Ok(r) => {
                summary.failed += 1;
                let reason = one_line(&r.text);
                let reason = if reason.is_empty() { "(empty body)" } else { &reason };
                log(format!("[Push] FAILED tag={tag} {who} status={} reason={reason}", r.status));
            }
        }
    }
    let failed = if summary.failed > 0 { format!(", failed {}", summary.failed) } else { String::new() };
    let expired = if summary.expired.is_empty() { String::new() } else { format!(", expired {}", summary.expired.len()) };
    log(format!("[Push] tag={tag} delivered {}/{total}{failed}{expired}", summary.delivered));
    summary
}
