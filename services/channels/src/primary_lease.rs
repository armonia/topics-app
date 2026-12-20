//! The primary lease of Topics, read by this service (track T23 of `openspec/changes/nodo-principale-a-mano`, requirement
//! MACHINE-26 of armonia/topics-app). Only the machine that holds a valid lease opens WhatsApp and Discord, sends
//! messages and runs the jobs with `host: principale`.
//!
//! The lease is ONE small JSON object in an S3-compatible bucket, `{epoch, machineId, state, seq, nonce}`, written only by
//! the Topics server of the primary machine (`server/lib/primary-lease*.ts`), renewed every minute with a conditional
//! write, and lasting 5 minutes counted on the holder's own elapsed time. This service NEVER writes it: it reads it at
//! startup and every 10 s, and once more right before every send and every job (`confirm`).
//!
//! Settings are the same variables the Topics server reads, so one configuration feeds both, plus the id of the Topics
//! machine this service belongs to:
//! `TOPICS_PRIMARY_LEASE_ENDPOINT` (https), `TOPICS_PRIMARY_LEASE_BUCKET`, `TOPICS_PRIMARY_LEASE_KEY` (default
//! `primary-lease.json`), `TOPICS_PRIMARY_LEASE_REGION` (default `auto`), `TOPICS_PRIMARY_LEASE_CREDENTIALS_SECRET` (the
//! NAME of a secret, `service/account`, resolved by `secrets::lookup`, holding `{"accessKeyId", "secretAccessKey"}`) and
//! `TOPICS_PRIMARY_LEASE_MACHINE_ID`. None of them set: the lease is off and the service behaves exactly as before.
//! Some set and some missing: the configuration is broken and the service never counts as primary (prudent side).
//!
//! When is the lease valid for this machine. The object must name this machine, be in state `fatto` and not carry an
//! epoch lower than one already seen. Time follows the spec: no clock is ever compared with another machine's; elapsed
//! time is the larger of a clock that counts suspend (`CLOCK_BOOTTIME` on Linux, `mach_continuous_time` on macOS) and
//! the system clock, both local, re-read at every check, and two clocks that disagree by more than 5 s mean expired.
//!
//! What the spec does not say, because it is written for the holder: from when does a READER count the 5 minutes. The
//! holder counts from the start of its last successful renewal, which only it knows. The reader counts from the start of
//! its last successful read that still showed the PREVIOUS ETag, minus the store timeout of the holder's write (10 s).
//! What this guarantees: that read was served before the new object landed, so the reader's mark precedes the landing of
//! the ETag it relies on, and a claim by another machine waits for that ETag to stay still for lease + margin from ITS
//! first sight, which follows the landing. The reader closes the channels with 30 s of lease left, like the server
//! (`mayRunChannels`), so they are closed at least 45 s before any claim can write. What it does NOT guarantee: stopping
//! no later than the holder. A renewal whose request timed out on the holder's side can still land on the store; the
//! holder does not count it and stops on its older mark, the reader sees a new ETag and counts from about then. The
//! window against a claim is the one that matters for two open WhatsApp devices, and it holds in both cases. The 10 s
//! keep the reader in step with the holder when the renewal did count. The first ETag seen after startup has an
//! unknown age: it is NOT valid until a change is witnessed (the holder renews every minute).
//!
//! A failed or slow read changes nothing: the lease keeps decaying on the local clocks and counts as lost only when the
//! 5 minutes are over. `confirm` instead needs a read that answers: a send or a job never starts on a store that is mute.
use async_trait::async_trait;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const LEASE_MS: i64 = 5 * 60_000;
pub const CLOCK_DIVERGENCE_MS: i64 = 5_000;
/// The channels stay open, and a message to WhatsApp or Discord leaves, only with at least this much lease left: the
/// server's rule (`mayRunChannels` checks a send).
pub const SEND_MIN_REMAINING_MS: i64 = 30_000;
/// Every read of the store gives up after this: shorter than the 15 s margin, as every asynchronous effect in the spec.
pub const STORE_TIMEOUT: Duration = Duration::from_secs(10);
const STORE_TIMEOUT_MS: i64 = 10_000;
pub const POLL_EVERY: Duration = Duration::from_secs(10);
/// How a service that lost the lease exits: 69 (EX_UNAVAILABLE). Never 75, which the systemd unit written by
/// `tools/cutover.sh` keeps off on purpose (`RestartPreventExitStatus=75`, another service holds the folder): a lost lease
/// must come back by itself and wait for the lease. launchd restarts on any exit (`KeepAlive` true).
pub const LEASE_LOST_EXIT: i32 = 69;
/// How long a job of the main node run by hand (`cron-run`, `job-fire`) waits for a renewal it can count from:
/// `JC_LEASE_WAIT_SECS`, default 75 (the holder renews every 60 s).
pub const MANUAL_WAIT_ENV: &str = "JC_LEASE_WAIT_SECS";
/// The longest a send may take while the lease is on (the server's EFFECT_TIMEOUT_MS).
pub const EFFECT_TIMEOUT: Duration = Duration::from_secs(10);

pub const ENDPOINT_ENV: &str = "TOPICS_PRIMARY_LEASE_ENDPOINT";
pub const BUCKET_ENV: &str = "TOPICS_PRIMARY_LEASE_BUCKET";
pub const KEY_ENV: &str = "TOPICS_PRIMARY_LEASE_KEY";
pub const REGION_ENV: &str = "TOPICS_PRIMARY_LEASE_REGION";
pub const CREDENTIALS_SECRET_ENV: &str = "TOPICS_PRIMARY_LEASE_CREDENTIALS_SECRET";
pub const MACHINE_ID_ENV: &str = "TOPICS_PRIMARY_LEASE_MACHINE_ID";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeaseObject {
    pub epoch: u64,
    pub machine_id: String,
    pub state: String,
    pub seq: u64,
}

/// The parsed object, or None for a body that is not one (a failed read, never a free lease). Same checks as Topics.
pub fn parse_lease_object(text: &str) -> Option<LeaseObject> {
    let v: serde_json::Value = serde_json::from_str(text).ok()?;
    let o = v.as_object()?;
    let epoch = o.get("epoch")?.as_u64()?;
    let machine_id = o.get("machineId")?.as_str()?;
    if machine_id.is_empty() || machine_id.len() > 128 {
        return None;
    }
    let state = o.get("state")?.as_str()?;
    if !matches!(state, "fatto" | "in_corso" | "dimesso") {
        return None;
    }
    let seq = o.get("seq")?.as_u64()?;
    for f in ["from", "nonce", "fromNonce"] {
        if let Some(x) = o.get(f) {
            if x.as_str().is_none_or(|s| s.len() > 128) {
                return None;
            }
        }
    }
    Some(LeaseObject { epoch, machine_id: machine_id.into(), state: state.into(), seq })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LeaseRead {
    Found { etag: String, lease: LeaseObject },
    Missing,
}

/// Where the object lives. Every error (network, 5xx, unreadable body) is a failed read.
#[async_trait]
pub trait LeaseStore: Send + Sync {
    async fn read(&self) -> Result<LeaseRead, String>;
}

/// The two local clocks, in ms from an arbitrary origin.
pub trait Clocks: Send + Sync {
    /// Counts suspend and sleep.
    fn suspend_aware_ms(&self) -> i64;
    /// The system clock: it may jump, it is only the second opinion.
    fn wall_ms(&self) -> i64;
}

pub struct SystemClocks;

#[cfg(target_os = "macos")]
mod mach {
    #[repr(C)]
    #[derive(Default)]
    pub struct TimebaseInfo {
        pub numer: u32,
        pub denom: u32,
    }
    unsafe extern "C" {
        pub fn mach_continuous_time() -> u64;
        pub fn mach_timebase_info(info: *mut TimebaseInfo) -> i32;
    }
}

impl Clocks for SystemClocks {
    fn suspend_aware_ms(&self) -> i64 {
        #[cfg(target_os = "linux")]
        {
            let mut t = libc::timespec { tv_sec: 0, tv_nsec: 0 };
            // SAFETY: plain syscall writing into a struct we own
            unsafe { libc::clock_gettime(libc::CLOCK_BOOTTIME, &mut t) };
            t.tv_sec * 1000 + t.tv_nsec / 1_000_000
        }
        #[cfg(target_os = "macos")]
        {
            let mut info = mach::TimebaseInfo::default();
            // SAFETY: libSystem calls; the struct is ours and has the layout of mach_timebase_info_data_t
            let ticks = unsafe {
                mach::mach_timebase_info(&mut info);
                mach::mach_continuous_time()
            };
            (ticks as u128 * info.numer.max(1) as u128 / info.denom.max(1) as u128 / 1_000_000) as i64
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        {
            0
        }
    }
    fn wall_ms(&self) -> i64 {
        crate::store::now_ms()
    }
}

/// The clocks of this machine, or None where no clock counts suspend (Windows): the lease is then never valid.
pub fn system_clocks() -> Option<Arc<dyn Clocks>> {
    if cfg!(any(target_os = "linux", target_os = "macos")) { Some(Arc::new(SystemClocks)) } else { None }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Mark {
    suspend_aware: i64,
    wall: i64,
}

impl Mark {
    fn now(c: &dyn Clocks) -> Mark {
        Mark { suspend_aware: c.suspend_aware_ms(), wall: c.wall_ms() }
    }
}

/// What a check is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Effect {
    /// The channels stay open (and open at startup): `SEND_MIN_REMAINING_MS` of lease left, as a send.
    Open,
    /// A message leaves: it also needs `SEND_MIN_REMAINING_MS` of lease left.
    Send,
    /// A job with `host: principale` starts.
    Cron,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// Configuration incomplete (what is missing).
    Broken(String),
    NoClock,
    /// No object read yet, or the object names another machine, or it is not `fatto`, or an older epoch.
    NotHolding,
    /// The object is ours but its age is not known yet: no change witnessed since startup.
    AgeUnknown,
    Expired,
    ClocksDiverged,
    TooLittleLease,
    /// `confirm` needs a read that answers.
    StoreUnreachable,
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Refusal::Broken(m) => write!(f, "lease configurata a metà, manca {m}"),
            Refusal::NoClock => write!(f, "nessun orologio che conta la sospensione"),
            Refusal::NotHolding => write!(f, "la lease non è di questa macchina"),
            Refusal::AgeUnknown => write!(f, "lease di questa macchina, età ancora ignota (si aspetta un rinnovo)"),
            Refusal::Expired => write!(f, "lease scaduta"),
            Refusal::ClocksDiverged => write!(f, "orologi locali discordi oltre 5 s"),
            Refusal::TooLittleLease => write!(f, "meno di 30 s di lease"),
            Refusal::StoreUnreachable => write!(f, "lease non confermata: lettura fallita o oltre 10 s"),
        }
    }
}

#[derive(Default)]
struct View {
    /// The ETag ("" for a missing object) of the last successful read, and the start of that read.
    last: Option<(String, Mark)>,
    mine: bool,
    /// From when the current object counts; None = age unknown.
    since: Option<Mark>,
    max_epoch: u64,
}

pub struct Reader {
    store: Arc<dyn LeaseStore>,
    clocks: Option<Arc<dyn Clocks>>,
    machine_id: String,
    broken: Option<String>,
    view: Mutex<View>,
    // one read at a time: an older answer landing after a newer one must not roll the view back
    reading: tokio::sync::Mutex<()>,
}

struct NoStore;

#[async_trait]
impl LeaseStore for NoStore {
    async fn read(&self) -> Result<LeaseRead, String> {
        Err("nessuna lease configurata".into())
    }
}

impl Reader {
    pub fn new(store: Arc<dyn LeaseStore>, clocks: Option<Arc<dyn Clocks>>, machine_id: &str) -> Arc<Reader> {
        Arc::new(Reader { store, clocks, machine_id: machine_id.into(), broken: None, view: Default::default(), reading: Default::default() })
    }

    /// A reader that is never valid: the configuration is incomplete.
    pub fn broken(missing: &str) -> Arc<Reader> {
        Arc::new(Reader { store: Arc::new(NoStore), clocks: None, machine_id: String::new(), broken: Some(missing.into()), view: Default::default(), reading: Default::default() })
    }

    /// One read of the store. False when it failed or timed out: nothing changes then.
    pub async fn poll(&self) -> bool {
        if self.broken.is_some() {
            return false;
        }
        let Some(clocks) = self.clocks.clone() else { return false };
        let _one = self.reading.lock().await;
        let start = Mark::now(clocks.as_ref());
        let res = match tokio::time::timeout(STORE_TIMEOUT, self.store.read()).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) | Err(_) => return false,
        };
        let (id, object) = match res {
            LeaseRead::Found { etag, lease } => (etag, Some(lease)),
            LeaseRead::Missing => (String::new(), None),
        };
        let mut v = self.view.lock().unwrap();
        if v.last.as_ref().is_none_or(|(prev, _)| *prev != id) {
            // the previous read did not show this object yet: it landed after that read started
            v.since = v.last.as_ref().map(|(_, m)| Mark { suspend_aware: m.suspend_aware - STORE_TIMEOUT_MS, wall: m.wall - STORE_TIMEOUT_MS });
        }
        v.mine = object.as_ref().is_some_and(|o| o.epoch >= v.max_epoch && o.machine_id == self.machine_id && o.state == "fatto");
        if let Some(o) = &object {
            v.max_epoch = v.max_epoch.max(o.epoch);
        }
        v.last = Some((id, start));
        true
    }

    /// Whether this machine holds the lease now: the clocks are read again, never a cached answer. Ok = ms left.
    pub fn check(&self, effect: Effect) -> Result<i64, Refusal> {
        if let Some(m) = &self.broken {
            return Err(Refusal::Broken(m.clone()));
        }
        let Some(clocks) = &self.clocks else { return Err(Refusal::NoClock) };
        let v = self.view.lock().unwrap();
        if !v.mine {
            return Err(Refusal::NotHolding);
        }
        let Some(since) = v.since else { return Err(Refusal::AgeUnknown) };
        let now = Mark::now(clocks.as_ref());
        let (by_suspend, by_wall) = (now.suspend_aware - since.suspend_aware, now.wall - since.wall);
        if (by_suspend - by_wall).abs() > CLOCK_DIVERGENCE_MS {
            return Err(Refusal::ClocksDiverged);
        }
        let remaining = LEASE_MS - by_suspend.max(by_wall);
        if remaining <= 0 {
            return Err(Refusal::Expired);
        }
        if matches!(effect, Effect::Send | Effect::Open) && remaining < SEND_MIN_REMAINING_MS {
            return Err(Refusal::TooLittleLease);
        }
        Ok(remaining)
    }

    /// Right before a send or a job: a valid lease, a read of the store that answers and still shows it ours, and the
    /// lease still valid after that read.
    pub async fn confirm(&self, effect: Effect) -> Result<i64, Refusal> {
        self.check(effect)?;
        if !self.poll().await {
            return Err(Refusal::StoreUnreachable);
        }
        self.check(effect)
    }

    /// Reads the store every `POLL_EVERY` for the life of the process: the age of the lease is known only from a change
    /// seen between two reads, and a send or a job confirms against what these reads saw.
    pub fn spawn_poller(self: &Arc<Self>) {
        let me = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(POLL_EVERY).await;
                me.poll().await;
            }
        });
    }

    /// Returns once the channels may no longer stay open (the poller keeps the view fresh).
    pub async fn until_lost(&self) -> Refusal {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            if let Err(why) = self.check(Effect::Open) {
                return why;
            }
        }
    }

    /// Reads at once and then every `POLL_EVERY` until the channels may open. `waiting` hears the first refusal.
    pub async fn until_held(&self, mut waiting: impl FnMut(&Refusal)) {
        let mut told = false;
        loop {
            self.poll().await;
            match self.check(Effect::Open) {
                Ok(_) => return,
                Err(why) if !told => {
                    told = true;
                    waiting(&why);
                }
                Err(_) => {}
            }
            tokio::time::sleep(POLL_EVERY).await;
        }
    }
}

/// Who follows the lease inside the service. The scheduler always: the role may change under a live service
/// (`cutover.sh role`), and from then on the main node's jobs must still pass through the lease. The outbox only where
/// the channels are open: a closed machine relays its messages to the main node, which is not a send to WhatsApp.
pub fn attach(reader: &Arc<Reader>, opens: bool, outbox: &crate::outbox::Outbox, scheduler: &crate::cron::Scheduler) {
    let _ = scheduler.lease.set(Arc::clone(reader));
    if opens {
        let _ = outbox.lease.set(Arc::clone(reader));
    }
}

/// The reader of a job run by hand: from the environment, after waiting up to `JC_LEASE_WAIT_SECS` (default 75) for a
/// renewal it can count from. None when the lease is off. Whether the job runs is still decided by `confirm`.
pub async fn reader_for_manual_run() -> Option<Arc<Reader>> {
    let reader = reader_from_env()?;
    let wait = std::env::var(MANUAL_WAIT_ENV).ok().and_then(|v| v.trim().parse().ok()).unwrap_or(75u64);
    let _ = tokio::time::timeout(Duration::from_secs(wait), reader.until_held(|_| ())).await;
    Some(reader)
}

// --- Configuration -----------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Settings {
    pub endpoint: String,
    pub bucket: String,
    pub key: String,
    pub region: String,
    pub credentials_secret: String,
    pub machine_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Config {
    Off,
    On(Settings),
    Broken(Vec<String>),
}

pub fn config_from(env: impl Fn(&str) -> Option<String>) -> Config {
    let read = |n: &str| env(n).map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let (endpoint, bucket, key, region, secret, machine) = (read(ENDPOINT_ENV), read(BUCKET_ENV), read(KEY_ENV), read(REGION_ENV), read(CREDENTIALS_SECRET_ENV), read(MACHINE_ID_ENV));
    if [&endpoint, &bucket, &key, &region, &secret, &machine].iter().all(|v| v.is_none()) {
        return Config::Off;
    }
    let mut missing: Vec<String> = [(ENDPOINT_ENV, &endpoint), (BUCKET_ENV, &bucket), (CREDENTIALS_SECRET_ENV, &secret), (MACHINE_ID_ENV, &machine)]
        .iter()
        .filter(|(_, v)| v.is_none())
        .map(|(n, _)| n.to_string())
        .collect();
    if endpoint.as_deref().is_some_and(|e| !e.starts_with("https://")) {
        missing.push(format!("{ENDPOINT_ENV} (solo https)"));
    }
    if !missing.is_empty() {
        return Config::Broken(missing);
    }
    Config::On(Settings {
        endpoint: endpoint.unwrap().trim_end_matches('/').to_string(),
        bucket: bucket.unwrap(),
        key: key.unwrap_or_else(|| "primary-lease.json".into()),
        region: region.unwrap_or_else(|| "auto".into()),
        credentials_secret: secret.unwrap(),
        machine_id: machine.unwrap(),
    })
}

/// The reader of this process, from the environment; None when the lease is off.
pub fn reader_from_env() -> Option<Arc<Reader>> {
    match config_from(|n| std::env::var(n).ok()) {
        Config::Off => None,
        Config::Broken(missing) => Some(Reader::broken(&missing.join(", "))),
        Config::On(s) => {
            let machine = s.machine_id.clone();
            Some(Reader::new(Arc::new(S3Store::new(s)), system_clocks(), &machine))
        }
    }
}

// --- S3 store (AWS Signature Version 4, path-style, GET only) ------------------------------------------------------

#[derive(Clone)]
pub struct S3Store {
    settings: Settings,
    agent: ureq::Agent,
}

impl S3Store {
    pub fn new(settings: Settings) -> S3Store {
        let agent = ureq::Agent::config_builder().http_status_as_error(false).timeout_global(Some(STORE_TIMEOUT)).build().into();
        S3Store { settings, agent }
    }

    fn read_blocking(&self) -> Result<LeaseRead, String> {
        let (service, account) = secret_ref(&self.settings.credentials_secret).ok_or("nome del segreto della lease non valido")?;
        let creds = crate::secrets::lookup(service, account).and_then(|v| parse_credentials(&v)).ok_or("segreto della lease assente o illeggibile")?;
        let url = object_url(&self.settings);
        let mut req = self.agent.get(&url);
        for (k, v) in sign_get(&url, &creds, &self.settings.region, chrono::Utc::now())? {
            req = req.header(k, v);
        }
        let mut res = req.call().map_err(|e| e.to_string())?;
        let status = res.status().as_u16();
        if status == 404 {
            return Ok(LeaseRead::Missing);
        }
        if status != 200 {
            return Err(format!("lettura della lease: HTTP {status}"));
        }
        let etag = res.headers().get("etag").and_then(|v| v.to_str().ok()).map(str::to_string).ok_or("lettura senza ETag")?;
        let body = res.body_mut().read_to_string().map_err(|e| e.to_string())?;
        let lease = parse_lease_object(&body).ok_or("oggetto della lease illeggibile")?;
        Ok(LeaseRead::Found { etag, lease })
    }
}

#[async_trait]
impl LeaseStore for S3Store {
    async fn read(&self) -> Result<LeaseRead, String> {
        let me = self.clone();
        tokio::task::spawn_blocking(move || me.read_blocking()).await.map_err(|e| e.to_string())?
    }
}

/// Path-style URL of the object, as Topics builds it.
pub fn object_url(s: &Settings) -> String {
    let key: Vec<String> = s.key.split('/').map(encode_segment).collect();
    format!("{}/{}/{}", s.endpoint, encode_segment(&s.bucket), key.join("/"))
}

/// `service/account` (optionally `keychain:service/account`): the service may contain slashes, the account may not.
pub fn secret_ref(name: &str) -> Option<(&str, &str)> {
    name.strip_prefix("keychain:").unwrap_or(name).rsplit_once('/').filter(|(s, a)| !s.is_empty() && !a.is_empty())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Credentials {
    pub access_key_id: String,
    pub secret_access_key: String,
}

pub fn parse_credentials(value: &str) -> Option<Credentials> {
    let v: serde_json::Value = serde_json::from_str(value).ok()?;
    let id = v.get("accessKeyId")?.as_str().filter(|s| !s.is_empty())?;
    let secret = v.get("secretAccessKey")?.as_str().filter(|s| !s.is_empty())?;
    Some(Credentials { access_key_id: id.into(), secret_access_key: secret.into() })
}

/// RFC 3986 encoding of one path segment, as SigV4 wants it.
fn encode_segment(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn sha256_hex(data: &[u8]) -> String {
    use sha2::Digest;
    hex(&sha2::Sha256::digest(data))
}

fn hmac(key: &[u8], data: &str) -> Vec<u8> {
    use hmac::{KeyInit, Mac};
    let mut m = hmac::Hmac::<sha2::Sha256>::new_from_slice(key).expect("HMAC takes a key of any length");
    m.update(data.as_bytes());
    m.finalize().into_bytes().to_vec()
}

/// The headers of a signed GET with an empty body: `x-amz-date`, `x-amz-content-sha256`, `authorization`.
pub fn sign_get(url: &str, c: &Credentials, region: &str, now: chrono::DateTime<chrono::Utc>) -> Result<Vec<(String, String)>, String> {
    let rest = url.strip_prefix("https://").ok_or("endpoint non https")?;
    let (host, path) = rest.split_once('/').map(|(h, p)| (h, format!("/{p}"))).unwrap_or((rest, "/".into()));
    let signed_at = now.format("%Y%m%dT%H%M%SZ").to_string();
    let day = &signed_at[..8];
    let payload = sha256_hex(b"");
    let canonical = format!("GET\n{path}\n\nhost:{host}\nx-amz-content-sha256:{payload}\nx-amz-date:{signed_at}\n\nhost;x-amz-content-sha256;x-amz-date\n{payload}");
    let scope = format!("{day}/{region}/s3/aws4_request");
    let to_sign = format!("AWS4-HMAC-SHA256\n{signed_at}\n{scope}\n{}", sha256_hex(canonical.as_bytes()));
    let key = hmac(&hmac(&hmac(&hmac(format!("AWS4{}", c.secret_access_key).as_bytes(), day), region), "s3"), "aws4_request");
    let signature = hex(&hmac(&key, &to_sign));
    Ok(vec![
        ("x-amz-date".into(), signed_at.clone()),
        ("x-amz-content-sha256".into(), payload),
        ("authorization".into(), format!("AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature={signature}", c.access_key_id)),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn off_when_nothing_is_set_broken_when_half_set() {
        assert_eq!(config_from(|_| None), Config::Off);
        assert_eq!(config_from(|n| (n == BUCKET_ENV).then(|| "b".into())), Config::Broken(vec![ENDPOINT_ENV.into(), CREDENTIALS_SECRET_ENV.into(), MACHINE_ID_ENV.into()]));
        let on = config_from(|n| match n {
            ENDPOINT_ENV => Some("https://s3.example.test/".into()),
            BUCKET_ENV => Some("b".into()),
            CREDENTIALS_SECRET_ENV => Some("lease/r2".into()),
            MACHINE_ID_ENV => Some("m1".into()),
            _ => None,
        });
        let Config::On(s) = on else { panic!("{on:?}") };
        assert_eq!((s.endpoint.as_str(), s.key.as_str(), s.region.as_str()), ("https://s3.example.test", "primary-lease.json", "auto"));
        assert!(matches!(config_from(|n| (n != KEY_ENV && n != REGION_ENV).then(|| "http://x".into())), Config::Broken(m) if m.iter().any(|x| x.contains("https"))));
    }

    #[test]
    fn parses_what_topics_writes_and_refuses_the_rest() {
        let ok = r#"{"epoch":3,"machineId":"m1","state":"fatto","seq":9,"nonce":"n"}"#;
        assert_eq!(parse_lease_object(ok), Some(LeaseObject { epoch: 3, machine_id: "m1".into(), state: "fatto".into(), seq: 9 }));
        assert_eq!(parse_lease_object(r#"{"epoch":3,"machineId":"m1","state":"preso","seq":9}"#), None);
        assert_eq!(parse_lease_object(r#"{"epoch":-1,"machineId":"m1","state":"fatto","seq":9}"#), None);
        assert_eq!(parse_lease_object(r#"{"epoch":3,"machineId":"","state":"fatto","seq":9}"#), None);
        assert_eq!(parse_lease_object("not json"), None);
    }

    #[test]
    fn secret_names() {
        assert_eq!(secret_ref("keychain:topics/lease/r2"), Some(("topics/lease", "r2")));
        assert_eq!(secret_ref("lease"), None);
    }

    /// The same request signed by `signS3Request` of `server/lib/primary-lease-store.ts` (run once with bun, 15/12/2026):
    /// both sides must sign it byte for byte the same, or the bucket refuses one of them. The access key id is not part of
    /// the signed string, only of `Credential=`: it is a neutral word here so the secret scanner does not flag the fixture.
    #[test]
    fn signs_like_the_topics_server() {
        let c = Credentials { access_key_id: "test-access-key-id".into(), secret_access_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY".into() };
        let s = Settings { endpoint: "https://examplebucket.s3.example.test".into(), bucket: "lease-bucket".into(), key: "primary-lease.json".into(), region: "auto".into(), credentials_secret: String::new(), machine_id: String::new() };
        let now = chrono::DateTime::parse_from_rfc3339("2026-12-15T10:20:30Z").unwrap().with_timezone(&chrono::Utc);
        let h = sign_get(&object_url(&s), &c, "auto", now).unwrap();
        let get = |k: &str| h.iter().find(|(n, _)| n == k).unwrap().1.clone();
        assert_eq!(get("x-amz-date"), "20261215T102030Z");
        assert_eq!(get("x-amz-content-sha256"), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert_eq!(get("authorization"), "AWS4-HMAC-SHA256 Credential=test-access-key-id/20261215/auto/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=2d42caa2af4063eb3c912e9e6fa2270d9304e8749f0bbb958903b7ee67f12836");
    }
}
