//! Synthetic probes (probe.rs) through the real entry point: `TurnQueue::receive` and the real outbox, with a fake
//! transport that can be switched off. All on: the light and the full probe come out green and are in the history.
//! Transport off: the alarm fires with the cause read from the transport's error, once per streak, and a recovery
//! notice follows. Neutral ids only.
use async_trait::async_trait;
use jarvis_channels::channel::{Channel, Inbound, SendResult};
use jarvis_channels::outbox::Outbox;
use jarvis_channels::probe::{self, Alert, Cause, Config, Kind, Prober, Target};
use jarvis_channels::rules::{Group, Rules};
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{TurnConfig, TurnQueue};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc::UnboundedSender;

const PROBE_USER: &str = "probe-user";
const CHAT: &str = "120363000000000000@g.us";

struct Fake {
    name: &'static str,
    down: AtomicBool,
    error: &'static str,
    sent: Mutex<Vec<String>>,
}

#[async_trait]
impl Channel for Fake {
    fn name(&self) -> &str {
        self.name
    }
    async fn start(&self, _: UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, _chat: &str, text: &str, _: Option<&str>) -> SendResult {
        if self.down.load(Ordering::SeqCst) {
            return SendResult::err(self.error);
        }
        let mut s = self.sent.lock().unwrap();
        s.push(text.into());
        SendResult::ok_id(format!("out-{}", s.len()))
    }
    async fn stop(&self) {}
}

struct H {
    prober: Prober,
    cfg: Config,
    ch: Arc<Fake>,
    db: Db,
    _queue: Arc<TurnQueue>,
}

/// The service in miniature: queue, outbox ticking, receive loop. `engine` is a script standing for the model.
fn harness(tag: &str, channel: &'static str, error: &'static str) -> H {
    let dir: PathBuf = std::env::temp_dir().join(format!("jc-probe-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let ch = Arc::new(Fake { name: channel, down: AtomicBool::new(false), error, sent: Mutex::new(vec![]) });
    let channels: HashMap<String, Arc<dyn Channel>> = HashMap::from([(channel.to_string(), ch.clone() as Arc<dyn Channel>)]);
    let outbox = Arc::new(Outbox::new(db.clone(), channels, None));
    let rules = Rules { groups: vec![Group { channel: channel.into(), chat: CHAT.into(), active: true, mention: false, ..Default::default() }], ..Default::default() };
    // the model's stand-in answers like a walled turn does: through the binary's `send`
    let script = format!("export JARVIS_CHANNELS_HOME='{}'; cat >/dev/null; '{}' send pong >/dev/null; echo done", dir.display(), env!("CARGO_BIN_EXE_jarvis-channels"));
    let cmd = vec!["sh".into(), "-c".into(), script];
    let queue = TurnQueue::new(db.clone(), outbox.clone(), TurnConfig { cmd, max_seconds: 20 }, rules);
    let o = outbox.clone();
    tokio::spawn(async move {
        loop {
            o.tick().await;
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    });
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Inbound>();
    let q = queue.clone();
    tokio::spawn(async move {
        while let Some(m) = rx.recv().await {
            q.receive(&m);
            jarvis_channels::channel::stored(&m);
        }
    });
    let cfg = Config {
        user: PROBE_USER.into(),
        light_timeout_secs: 5,
        full_timeout_secs: 5,
        targets: vec![Target { channel: channel.into(), chat: CHAT.into(), ..Default::default() }],
        ..Default::default()
    };
    probe::set_active(Some(cfg.clone()));
    H { prober: Prober { home: dir, db: db.clone(), inbox: tx }, cfg, ch, db, _queue: queue }
}

async fn cycle(h: &H, kind: Kind, alerts: &mut Vec<Alert>) -> probe::Record {
    h.prober.cycle(&h.cfg, &h.cfg.targets[0], kind, &mut |a| alerts.push(a.clone())).await
}

// Probes share the process-wide active settings: one test at a time
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[tokio::test(flavor = "multi_thread")]
async fn light_probe_is_green_with_everything_on_and_leaves_history() {
    let _g = SERIAL.lock().await;
    let h = harness("green", "whatsapp", "client is not connected");
    let mut alerts = vec![];
    let r = cycle(&h, Kind::Light, &mut alerts).await;
    assert!(r.ok, "{r:?}");
    assert!(alerts.is_empty());
    assert!(h.ch.sent.lock().unwrap().iter().any(|t| t == "pong"));
    let hist = probe::history(&h.db, 5);
    assert_eq!(hist.len(), 1);
    assert!(hist[0].contains("light ok"), "{hist:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn transport_off_raises_the_alarm_with_the_cause_once_then_clears() {
    let _g = SERIAL.lock().await;
    let h = harness("off", "whatsapp", "client is not connected");
    h.ch.down.store(true, Ordering::SeqCst);
    let mut alerts = vec![];
    let r = cycle(&h, Kind::Light, &mut alerts).await;
    assert!(!r.ok);
    assert_eq!(r.cause, Some(Cause::WhatsappSession));
    assert_eq!(alerts.len(), 1);
    assert!(alerts[0].why.contains("sessione WhatsApp"), "{:?}", alerts[0]);
    // a second failure in the same streak says nothing new
    cycle(&h, Kind::Light, &mut alerts).await;
    assert_eq!(alerts.len(), 1);
    // it comes back: one recovery notice, and the unsent probes were revoked (no stale pong lands after recovery)
    h.ch.down.store(false, Ordering::SeqCst);
    assert!(cycle(&h, Kind::Light, &mut alerts).await.ok);
    assert_eq!(alerts.len(), 2);
    assert!(alerts[1].cleared);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(h.ch.sent.lock().unwrap().iter().filter(|t| *t == "pong").count(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn each_transport_error_reads_back_to_its_cause() {
    let _g = SERIAL.lock().await;
    for (channel, error, want) in [
        ("discord", "gateway not connected", Cause::DiscordGateway),
        ("whatsapp", "dns error: failed to lookup address", Cause::Network),
    ] {
        let h = harness(&format!("cause-{channel}"), channel, error);
        h.ch.down.store(true, Ordering::SeqCst);
        let mut alerts = vec![];
        let r = cycle(&h, Kind::Light, &mut alerts).await;
        assert_eq!(r.cause, Some(want), "{error}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn full_probe_needs_a_real_turn_and_is_green_when_the_reply_goes_out() {
    let _g = SERIAL.lock().await;
    let h = harness("full", "whatsapp", "client is not connected");
    let mut alerts = vec![];
    let r = cycle(&h, Kind::Full, &mut alerts).await;
    assert!(r.ok, "{r:?}");
    assert!(h.ch.sent.lock().unwrap().iter().any(|t| t.contains("pong")));
}

#[test]
fn classify_reads_quota_and_topics() {
    assert_eq!(probe::classify("whatsapp", "", false, Some(false), false), Cause::TopicsDown);
    assert_eq!(probe::classify("whatsapp", "", false, Some(true), true), Cause::Quota);
    assert_eq!(probe::classify("whatsapp", "", false, Some(true), false), Cause::NoAnswer);
}

#[test]
fn without_settings_nothing_is_enabled() {
    let dir = std::env::temp_dir().join(format!("jc-probe-none-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    assert!(!Config::load(&dir).enabled());
}
