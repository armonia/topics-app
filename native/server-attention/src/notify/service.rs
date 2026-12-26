//! `server/push-service.ts`: the VAPID keys and the send to every device.

use std::io::Write;
use std::path::Path;
use std::sync::{Arc, Mutex};

use super::delivery::{deliver_push, DeliveryTarget};
use super::devices::{parse_when_open, DeliverableSubscription, DEFAULT_WHEN_OPEN};
use super::webpush::{assert_vapid_details, generate_vapid_keys, VapidDetails, VapidKeys};
use crate::api::{DeliverySummary, OutgoingPushPayload};
use crate::notices::preferences::{notice_person_of, read_notice_preference};
use crate::notices::types::{notice_channel_of_device, NoticeDeviceChannel, NoticeType};
use crate::ports::PushPorts;

const DEFAULT_SUBJECT: &str = "mailto:admin@example.com";

fn owner_only(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    let _ = path;
}

/// Keys kept by an older release are copied once; the old file stays.
pub fn adopt_legacy_vapid_keys(keys: &Path, legacy: &Path) -> Result<(), String> {
    if legacy == keys || keys.exists() || !legacy.exists() {
        return Ok(());
    }
    if let Some(folder) = keys.parent() {
        std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
    }
    std::fs::copy(legacy, keys).map_err(|e| e.to_string())?;
    owner_only(keys);
    eprintln!("[Push] Copied the VAPID keys into the state folder");
    Ok(())
}

fn write_new(path: &Path, text: &str) -> std::io::Result<()> {
    if let Some(folder) = path.parent() {
        std::fs::create_dir_all(folder)?;
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)?.write_all(text.as_bytes())
}

/// Reads the keys, or writes new ones, and stops on a broken file or subject.
pub fn load_vapid(keys_path: &Path, legacy: Option<&Path>, subject: &str) -> Result<VapidKeys, String> {
    if let Some(legacy) = legacy {
        adopt_legacy_vapid_keys(keys_path, legacy)?;
    }
    let keys = if keys_path.exists() {
        let text = std::fs::read_to_string(keys_path).map_err(|e| e.to_string())?;
        let value: serde_json::Value = serde_json::from_str(&text).map_err(|e| format!("JSON Parse error: {e}"))?;
        let field = |name: &str| value.get(name).and_then(serde_json::Value::as_str).unwrap_or_default().to_string();
        VapidKeys { public_key: field("publicKey"), private_key: field("privateKey") }
    } else {
        let keys = generate_vapid_keys()?;
        let text = serde_json::to_string_pretty(&keys).map_err(|e| e.to_string())?;
        write_new(keys_path, &text).map_err(|e| e.to_string())?;
        eprintln!("[Push] Generated new VAPID keys");
        keys
    };
    assert_vapid_details(subject, &keys)?;
    Ok(keys)
}

/// Whom a push is for, when it is not for everybody.
#[derive(Debug, Clone)]
pub struct NoticeAudience {
    pub person_id: String,
    pub channel: NoticeDeviceChannel,
}

/// The sender of the process: the keys are read once, as Bun does.
pub struct PushService {
    ports: Arc<dyn PushPorts>,
    keys: Mutex<Option<VapidKeys>>,
}

impl PushService {
    pub fn new(ports: Arc<dyn PushPorts>) -> Self {
        Self { ports, keys: Mutex::new(None) }
    }

    fn subject(&self) -> String {
        self.ports.vapid_subject().filter(|s| !s.is_empty()).unwrap_or_else(|| DEFAULT_SUBJECT.into())
    }

    /// `initVapid`.
    pub fn init_vapid(&self) -> Result<VapidKeys, String> {
        let mut held = self.keys.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(keys) = held.as_ref() {
            return Ok(keys.clone());
        }
        let keys = load_vapid(&self.ports.vapid_keys_path(), self.ports.legacy_vapid_keys_path().as_deref(), &self.subject())?;
        *held = Some(keys.clone());
        Ok(keys)
    }

    /// `getVapidPublicKey`.
    pub fn public_key(&self) -> Result<String, String> {
        Ok(self.init_vapid()?.public_key)
    }

    /// The preferences of the device's person, asked before the device is written to.
    fn wants(&self, sub: &DeliverableSubscription, notice: NoticeType, to: Option<&NoticeAudience>) -> bool {
        // With no database the defaults apply, but an audience cannot be told apart.
        let mut keep = to.is_none();
        self.ports.with_db(&mut |db| {
            let person = notice_person_of(db, sub.auth_device_id.as_deref(), false);
            let channel = notice_channel_of_device(sub.user_agent.as_deref().or(sub.device_label.as_deref()));
            if to.is_some_and(|to| to.person_id != person || to.channel != channel) {
                keep = false;
                return;
            }
            let preference = read_notice_preference(db, &person, notice);
            keep = match channel {
                NoticeDeviceChannel::Mac => preference.mac,
                NoticeDeviceChannel::Phone => preference.phone,
            };
        });
        keep
    }

    /// `sendNotice`, the only way a push leaves: nothing in quiet mode, else one payload per device that wants it.
    pub async fn send_notice(&self, notice: NoticeType, payload: OutgoingPushPayload, to: Option<NoticeAudience>) -> Result<DeliverySummary, String> {
        if self.ports.quiet_skip("push notifications") {
            return Ok(DeliverySummary::default());
        }
        let keys = self.init_vapid()?;
        let mut subscriptions = self.ports.deliverable_subscriptions()?;
        subscriptions.retain(|sub| self.wants(sub, notice, to.as_ref()));
        let body = serde_json::to_value(&payload).map_err(|e| e.to_string())?;
        let targets = subscriptions
            .into_iter()
            .map(|sub| {
                let mut body = body.clone();
                if let Some(map) = body.as_object_mut() {
                    let when = sub.when_open.as_deref().and_then(parse_when_open).unwrap_or(DEFAULT_WHEN_OPEN);
                    map.insert("whenOpen".into(), when.into());
                }
                DeliveryTarget {
                    body: topics_server_core::js::stringify(&body),
                    endpoint: sub.endpoint,
                    keys_p256dh: sub.keys_p256dh,
                    keys_auth: sub.keys_auth,
                    label: sub.device_label,
                }
            })
            .collect();
        let vapid = VapidDetails { subject: self.subject(), public_key: keys.public_key, private_key: keys.private_key };
        let ports = self.ports.clone();
        let expired = move |endpoint: &str| ports.remove_subscription(endpoint);
        let now_s = topics_server_core::js::now_ms() / 1000;
        let tag = payload.tag.as_deref().unwrap_or("untagged");
        Ok(deliver_push(targets, tag, &vapid, self.ports.transport(), now_s, &expired, &|line| eprintln!("{line}")).await)
    }
}
