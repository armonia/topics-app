//! Every switcher account the cloud may launch on, in priority order: a new
//! session goes to the best one that has quota, is linked to GitHub and did not
//! just refuse; a refusal or a spent window moves to the next.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde::Serialize;
use serde_json::Value;

use super::flight::Flight;
use super::{js, lock, BoxFuture, Clock, Log};

/// The sessions API needs both scopes: an inference-only token gets 403.
pub const SESSION_SCOPES: [&str; 2] = ["user:profile", "user:sessions:claude_code"];

pub fn switcher_accounts_dir(home: &Path) -> PathBuf {
    home.join(".claude").join("account-switcher").join("accounts")
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct SwitcherAccount {
    /// The plan tier of its login (`rateLimitTier`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tier: Option<String>,
    pub name: String,
    pub label: Option<String>,
    pub priority: f64,
    /// Refused for payment: it takes no session.
    pub billing: bool,
}

/// The scopes of a saved login: its OAuth blob's, else the file's own.
pub(crate) fn scopes(login: &Value) -> Option<&Value> {
    let set = |v: &&Value| !v.is_null();
    login.get("claudeAiOauth").and_then(|o| o.get("scopes")).filter(set).or_else(|| login.get("scopes").filter(set))
}

/// `scopes.includes(..)` of Bun, which on a string looks for a piece of it.
pub(crate) fn can_open_sessions(scopes: Option<&Value>) -> bool {
    SESSION_SCOPES.iter().all(|want| match scopes {
        Some(Value::Array(list)) => list.iter().any(|s| s.as_str() == Some(want)),
        Some(Value::String(s)) => s.contains(want),
        _ => false,
    })
}

/// The names of the `<name>.json` files of a folder; `None` when it does not read.
pub(crate) fn json_names(dir: &Path) -> Option<Vec<String>> {
    let entries = std::fs::read_dir(dir).ok()?;
    Some(entries.flatten().filter_map(|e| e.file_name().to_str()?.strip_suffix(".json").map(str::to_owned)).collect())
}

pub(crate) fn read_text(path: &Path) -> Result<String, std::io::Error> {
    std::fs::read(path).map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

/// `rateLimitTier` of a login, which sizes its week in the pace.
fn tier_of(login: Option<&str>) -> Option<String> {
    let login: Value = serde_json::from_str(login?).ok()?;
    let credentials = login.get("claudeAiOauth").unwrap_or(&login);
    credentials.get("rateLimitTier").and_then(Value::as_str).map(js::trim).filter(|t| !t.is_empty()).map(str::to_string)
}

/// The accounts of the switcher's folder.
pub struct SwitcherAccounts {
    dir: PathBuf,
    log: Log,
    unreadable_billing: Mutex<HashSet<String>>,
}

impl SwitcherAccounts {
    pub fn new(dir: PathBuf, log: Log) -> Self {
        Self { dir, log, unreadable_billing: Mutex::default() }
    }

    /// `<name>.billing` holds a record while Anthropic refuses the account for
    /// payment. No file, or one that does not parse, is a normal account.
    fn payment_blocked(&self, name: &str) -> bool {
        let why = match read_text(&self.dir.join(format!("{name}.billing"))) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return false,
            Err(e) => e.to_string(),
            Ok(text) => match serde_json::from_str::<Value>(&text) {
                Ok(Value::Object(_)) => return true,
                Ok(_) => "not a record".into(),
                Err(e) => format!("JSON Parse error: {e}"),
            },
        };
        if lock(&self.unreadable_billing).insert(name.to_owned()) {
            (self.log)(&format!("[claude-cloud] {name}.billing is unreadable, the account is treated as paid: {why}"));
        }
        false
    }

    /// Those whose login can open cloud sessions, priority first (missing = 0), then name.
    pub fn list(&self) -> Vec<SwitcherAccount> {
        let read = |name: &str, what: &str| read_text(&self.dir.join(format!("{name}.{what}"))).ok().map(|t| js::trim(&t).to_owned());
        let mut out: Vec<SwitcherAccount> = json_names(&self.dir)
            .unwrap_or_default()
            .into_iter()
            .filter(|name| read(name, "json").and_then(|t| serde_json::from_str::<Value>(&t).ok()).is_some_and(|login| can_open_sessions(scopes(&login))))
            .map(|name| SwitcherAccount {
                tier: tier_of(read(&name, "json").as_deref()),
                label: read(&name, "label"),
                priority: js::number(&read(&name, "priority").unwrap_or_default()).unwrap_or(0.0),
                billing: self.payment_blocked(&name),
                name,
            })
            .collect();
        out.sort_by(|a, b| b.priority.total_cmp(&a.priority).then_with(|| js::locale_compare(&a.name, &b.name)));
        out
    }
}

/// Utilization of the two windows, 0..100; `None` = unreadable, never excludes the account.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountQuota {
    pub five_hour: Option<f64>,
    pub seven_day: Option<f64>,
    pub resets_at_ms: Option<i64>,
    pub week_resets_at_ms: Option<i64>,
}

/// At or above this utilization a window counts as spent.
pub const ACCOUNT_QUOTA_THRESHOLD: f64 = 95.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AccountBlock {
    Quota,
    Github,
    Refused,
}

impl AccountBlock {
    /// How long an account stays skipped after a refusal with no published end.
    pub fn default_ms(self) -> i64 {
        match self {
            Self::Quota | Self::Refused => 30 * 60_000,
            Self::Github => 6 * 3_600_000,
        }
    }

    fn state(self) -> &'static str {
        match self {
            Self::Quota => "quota",
            Self::Github => "github",
            Self::Refused => "refused",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudAccountRow {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tier: Option<String>,
    pub account: String,
    pub label: Option<String>,
    pub priority: f64,
    pub live_sessions: u32,
    pub five_hour: Option<f64>,
    pub seven_day: Option<f64>,
    pub week_resets_at_ms: Option<i64>,
    /// `ok`, or why it is skipped now: `quota`, `github`, `refused`, `billing`.
    pub state: &'static str,
    pub reason: Option<String>,
    pub until: Option<i64>,
}

#[async_trait]
pub trait AccountRotation: Send + Sync {
    /// Reads every account's quota again if the kept reading is old, before a launch chooses.
    async fn refresh(&self);
    /// Accounts a new session may try, best first.
    fn order(&self) -> Vec<String>;
    /// The account refused or ran out: skip it until `until_ms` (default by kind).
    fn block(&self, account: &str, kind: AccountBlock, why: &str, until_ms: Option<i64>);
    /// One line per account.
    fn rows(&self, live_of: &dyn Fn(&str) -> u32) -> Vec<CloudAccountRow>;
}

pub type QuotaOf = Arc<dyn Fn(&str) -> Option<AccountQuota> + Send + Sync>;

pub struct RotationDeps {
    pub accounts: Arc<dyn Fn() -> Vec<SwitcherAccount> + Send + Sync>,
    /// Last known quota of an account (cached reader).
    pub quota_of: Option<QuotaOf>,
    /// Fallback while `quota_of` has no answer yet: the sampler's last reading.
    pub reading_of: Option<Arc<dyn Fn(&SwitcherAccount) -> Option<AccountQuota> + Send + Sync>>,
    pub now: Clock,
    /// Waits for a current `quota_of` of one account.
    pub refresh_quota: Option<Arc<dyn Fn(String) -> BoxFuture<()> + Send + Sync>>,
    /// An account was just skipped: whoever keeps a view of the order reads it again.
    pub on_block: Option<Arc<dyn Fn() + Send + Sync>>,
}

struct Block {
    kind: AccountBlock,
    why: String,
    until: i64,
}

pub struct CloudAccountRotation {
    deps: RotationDeps,
    blocks: Mutex<HashMap<String, Block>>,
    /// The last weekly renewal each account reported: a read answering 429 must not forget it.
    renewals: Mutex<HashMap<String, i64>>,
}

type State = (&'static str, Option<String>, Option<i64>);

impl CloudAccountRotation {
    pub fn new(deps: RotationDeps) -> Self {
        Self { deps, blocks: Mutex::default(), renewals: Mutex::default() }
    }

    fn quota_for(&self, a: &SwitcherAccount) -> Option<AccountQuota> {
        let live = self.deps.quota_of.as_ref().and_then(|f| f(&a.name));
        live.or_else(|| self.deps.reading_of.as_ref().and_then(|f| f(a)))
    }

    fn renewal_of(&self, a: &SwitcherAccount) -> Option<i64> {
        let mut renewals = lock(&self.renewals);
        if let Some(read) = self.quota_for(a).and_then(|q| q.week_resets_at_ms).filter(|r| *r != 0) {
            renewals.insert(a.name.clone(), read);
        }
        renewals.get(&a.name).copied().filter(|kept| *kept > (self.deps.now)())
    }

    fn state_of(&self, a: &SwitcherAccount) -> State {
        if a.billing {
            return ("billing", Some("subscription unpaid or cancelled".into()), None);
        }
        {
            let mut blocks = lock(&self.blocks);
            if blocks.get(&a.name).is_some_and(|b| b.until <= (self.deps.now)()) {
                blocks.remove(&a.name);
            }
            if let Some(b) = blocks.get(&a.name) {
                return (b.kind.state(), Some(b.why.clone()), Some(b.until));
            }
        }
        if let Some(q) = self.quota_for(a) {
            let used = q.five_hour.unwrap_or(0.0).max(q.seven_day.unwrap_or(0.0));
            if used >= ACCOUNT_QUOTA_THRESHOLD {
                return ("quota", Some(format!("quota at {used}%")), q.resets_at_ms);
            }
        }
        ("ok", None, None)
    }
}

#[async_trait]
impl AccountRotation for CloudAccountRotation {
    async fn refresh(&self) {
        let Some(refresh) = &self.deps.refresh_quota else { return };
        let mut all = tokio::task::JoinSet::new();
        for a in (self.deps.accounts)() {
            all.spawn(refresh(a.name));
        }
        while all.join_next().await.is_some() {}
    }

    /// A known quota under the threshold goes before one nobody has measured yet.
    fn order(&self) -> Vec<String> {
        let ok = (self.deps.accounts)().into_iter().filter(|a| self.state_of(a).0 == "ok");
        let (known, unknown): (Vec<_>, Vec<_>) = ok.partition(|a| self.quota_for(a).is_some_and(|q| q.five_hour.is_some() || q.seven_day.is_some()));
        known.into_iter().chain(unknown).map(|a| a.name).collect()
    }

    fn block(&self, account: &str, kind: AccountBlock, why: &str, until_ms: Option<i64>) {
        let now = (self.deps.now)();
        let until = until_ms.filter(|u| *u != 0 && *u > now).unwrap_or_else(|| now.saturating_add(kind.default_ms()));
        lock(&self.blocks).insert(account.to_owned(), Block { kind, why: js::head(why, 160), until });
        if let Some(told) = &self.deps.on_block {
            told();
        }
    }

    fn rows(&self, live_of: &dyn Fn(&str) -> u32) -> Vec<CloudAccountRow> {
        (self.deps.accounts)()
            .into_iter()
            .map(|a| {
                let q = self.quota_for(&a).unwrap_or_default();
                let week_resets_at_ms = self.renewal_of(&a);
                let (state, reason, until) = self.state_of(&a);
                CloudAccountRow {
                    live_sessions: live_of(&a.name),
                    account: a.name,
                    label: a.label,
                    priority: a.priority,
                    tier: a.tier,
                    five_hour: q.five_hour,
                    seven_day: q.seven_day,
                    week_resets_at_ms,
                    state,
                    reason,
                    until,
                }
            })
            .collect()
    }
}

/// How long a launch waits for a quota read before going on with the last one.
const REFRESH_WAIT: Duration = Duration::from_secs(5);

/// `Err` = the read failed: the last value stays.
pub type QuotaRead = Arc<dyn Fn(String) -> BoxFuture<Result<Option<AccountQuota>, String>> + Send + Sync>;

#[derive(Default)]
struct Kept {
    at: Option<i64>,
    quota: Option<AccountQuota>,
    asking: Flight,
}

/// A synchronous quota reader over an async source: answers the last value and
/// refreshes in the background every `ttl_ms`. Call it inside a tokio runtime.
pub struct CachedQuotaReader {
    read: QuotaRead,
    ttl_ms: i64,
    now: Clock,
    cache: Arc<Mutex<HashMap<String, Kept>>>,
}

impl CachedQuotaReader {
    /// `ttl_ms` defaults to one minute.
    pub fn new(read: QuotaRead, ttl_ms: Option<i64>, now: Clock) -> Self {
        Self { read, ttl_ms: ttl_ms.unwrap_or(60_000), now, cache: Arc::default() }
    }

    fn look(&self, account: &str) -> (Option<AccountQuota>, Flight) {
        let mut cache = lock(&self.cache);
        let kept = cache.entry(account.to_owned()).or_default();
        let (flight, quota) = (kept.asking.clone(), kept.quota.clone());
        drop(cache);
        flight.launch(|| {
            let at = lock(&self.cache).get(account).and_then(|kept| kept.at);
            if at.is_some_and(|at| (self.now)() - at < self.ttl_ms) {
                return None;
            }
            let (cache, now, name) = (self.cache.clone(), self.now.clone(), account.to_owned());
            let asked = (self.read)(name.clone());
            Some(async move {
                let answer = asked.await;
                if let Some(kept) = lock(&cache).get_mut(&name) {
                    if let Ok(quota) = answer {
                        kept.quota = quota;
                    }
                    kept.at = Some(now());
                }
            })
        });
        (quota, flight)
    }

    pub fn get(&self, account: &str) -> Option<AccountQuota> {
        self.look(account).0
    }

    /// Resolves once the kept value is fresh, or after a few seconds of silence.
    pub async fn refresh(&self, account: &str) {
        let (_, asking) = self.look(account);
        let _ = tokio::time::timeout(REFRESH_WAIT, asking.settled()).await;
    }
}
