//! THE SERVER HOLDS THE GITHUB TOKEN, SO `gh` STOPS OPENING THE KEYCHAIN
//! (`server/services/github-token.ts`). It reads it once with `gh auth token`
//! and hands it to its `gh` and git-network children as `GH_TOKEN`: in the
//! environment only, never in argv, on disk or in a log. It is read again after
//! an hour, or after GitHub refused it. Off until the server calls [`enable`]:
//! a test's fake `gh` is never asked for a token.

use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const TTL: Duration = Duration::from_secs(60 * 60);
/// A read that gave nothing, or gave back the refused token, is not repeated before this.
pub const RETRY: Duration = Duration::from_secs(60);
const READ_DEADLINE: Duration = Duration::from_secs(10);
/// Exit code of a `gh` call not made because the Keychain is locked (EX_TEMPFAIL).
pub const LOCKED_CODE: i64 = 75;
pub const LOCKED_WHY: &str = "keychain locked: gh not started";

/// What a call runs with. No `Debug`: it carries the token.
#[derive(Clone)]
pub enum Auth {
    /// As the server itself: no cache, not a GitHub call, or nothing to give.
    Plain,
    Token(Arc<str>),
    /// The call must not be started.
    Locked,
}

impl Auth {
    /// What to add to the child's environment.
    pub fn env(&self) -> Vec<(&str, &str)> {
        match self {
            Auth::Token(token) => vec![("GH_TOKEN", token)],
            _ => Vec::new(),
        }
    }
}

/// The outside world of the cache; tests replace it.
pub struct Deps {
    pub read: Box<dyn Fn() -> Option<String> + Send + Sync>,
    pub now: Box<dyn Fn() -> Instant + Send + Sync>,
    pub unlocked: Box<dyn Fn() -> Option<bool> + Send + Sync>,
    pub in_keychain: Box<dyn Fn() -> bool + Send + Sync>,
}

impl Default for Deps {
    fn default() -> Self {
        Self {
            read: Box::new(gh_auth_token),
            now: Box::new(Instant::now),
            unlocked: Box::new(crate::secret_cache::keychain_unlocked),
            in_keychain: Box::new(gh_keeps_token_in_keychain),
        }
    }
}

#[derive(Default)]
struct Held {
    read: Option<(Option<Arc<str>>, Instant)>,
    stale: bool,
    refused: Option<Arc<str>>,
}

pub struct TokenCache {
    deps: Deps,
    /// Held across the read: callers that arrive meanwhile share its answer.
    held: Mutex<Held>,
}

impl TokenCache {
    pub fn new(deps: Deps) -> Self {
        Self { deps, held: Mutex::default() }
    }

    fn held(&self) -> std::sync::MutexGuard<'_, Held> {
        self.held.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Blocking: once an hour it runs `gh`.
    pub fn get(&self) -> Auth {
        let answer = |token: &Option<Arc<str>>| token.clone().map_or(Auth::Plain, Auth::Token);
        let mut held = self.held();
        if let Some((token, at)) = &held.read {
            let lasts = if token.is_some() { TTL } else { RETRY };
            if !held.stale && (self.deps.now)().duration_since(*at) < lasts {
                return answer(token);
            }
        }
        // A locked Keychain is seen without any child, which would open the password dialog.
        if (self.deps.in_keychain)() && (self.deps.unlocked)() == Some(false) {
            return Auth::Locked;
        }
        let token: Option<Arc<str>> = (self.deps.read)().map(Arc::from);
        held.read = Some((token.clone(), (self.deps.now)()));
        held.stale = false;
        answer(&token)
    }

    /// GitHub refused `token`: the next [`Self::get`] reads it again.
    pub fn rejected(&self, token: &str) {
        let mut held = self.held();
        let Some((Some(current), at)) = &held.read else { return };
        if &**current != token {
            return;
        }
        // Already read again after this very refusal: a revoked token must not mean one read per call.
        if held.refused.as_deref() == Some(token) && (self.deps.now)().duration_since(*at) < RETRY {
            return;
        }
        held.refused = Some(Arc::from(token));
        held.stale = true;
    }

    /// The environment of one call of `argv`.
    pub fn auth_for<S: AsRef<str>>(&self, argv: &[S]) -> Auth {
        let ambient = ["GH_TOKEN", "GITHUB_TOKEN"].iter().any(|k| std::env::var_os(k).is_some_and(|v| !v.is_empty()));
        if ambient || !takes_token(argv) {
            return Auth::Plain;
        }
        match self.get() {
            // git may not need `gh` at all (SSH); `gh` would only open the password dialog.
            Auth::Locked if program(argv) != "gh" => Auth::Plain,
            auth => auth,
        }
    }

    /// After a failed call: what to run it again with, when the token it used was
    /// refused and a different one is there now. A 401 did nothing.
    pub fn retry<S: AsRef<str>>(&self, argv: &[S], used: &Auth, code: i64, stderr: &str) -> Option<Auth> {
        let Auth::Token(token) = used else { return None };
        if code == 0 || !is_refusal(stderr) {
            return None;
        }
        self.rejected(token);
        match self.auth_for(argv) {
            Auth::Token(next) if next != *token => Some(Auth::Token(next)),
            _ => None,
        }
    }
}

pub fn is_refusal(stderr: &str) -> bool {
    // The remote may name a user before the host, `https://<user>@host`.
    let refused_remote = stderr.split("Authentication failed for 'https://").skip(1).any(|rest| {
        let authority = rest.split(['/', '\'']).next().unwrap_or("");
        authority.rsplit('@').next() == Some("github.com")
    });
    refused_remote || ["HTTP 401", "Bad credentials"].iter().any(|m| stderr.contains(m))
}

fn program<S: AsRef<str>>(argv: &[S]) -> &str {
    let bin = argv.first().map_or("", |a| a.as_ref());
    let bin = bin.rsplit(['/', '\\']).next().unwrap_or(bin);
    bin.strip_suffix(".exe").unwrap_or(bin)
}

/// `gh` (but not `gh auth`, which manages the token itself) and git's remote subcommands.
pub fn takes_token<S: AsRef<str>>(argv: &[S]) -> bool {
    match program(argv) {
        "gh" => argv.get(1).is_none_or(|a| a.as_ref() != "auth"),
        "git" => {
            let mut rest = argv.iter().skip(1).map(AsRef::as_ref);
            while let Some(arg) = rest.next() {
                if ["-C", "-c", "--git-dir", "--work-tree"].contains(&arg) {
                    rest.next();
                } else if !arg.starts_with('-') {
                    return ["push", "fetch", "pull", "ls-remote", "clone"].contains(&arg);
                }
            }
            false
        }
        _ => false,
    }
}

fn gh_auth_token() -> Option<String> {
    let mut child = Command::new("gh").args(["auth", "token"]).env("GH_PROMPT_DISABLED", "1").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() < READ_DEADLINE => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let done = child.wait_with_output().ok()?;
    let token = String::from_utf8(done.stdout).ok()?.trim().to_string();
    (done.status.success() && token.len() >= 20 && !token.contains(char::is_whitespace)).then_some(token)
}

/// Whether `gh` keeps its token in the Keychain (no `oauth_token` in hosts.yml).
fn gh_keeps_token_in_keychain() -> bool {
    if !cfg!(target_os = "macos") {
        return false;
    }
    let filled = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    let dir = filled("GH_CONFIG_DIR").or_else(|| filled("XDG_CONFIG_HOME").map(|d| d.join("gh"))).or_else(|| filled("HOME").map(|d| d.join(".config").join("gh")));
    let hosts = dir.and_then(|d| std::fs::read_to_string(d.join("hosts.yml")).ok()).unwrap_or_default();
    !hosts.lines().any(|l| l.trim_start().starts_with("oauth_token:"))
}

static SERVER: OnceLock<TokenCache> = OnceLock::new();

/// Called once by the server's boot; `TOPICS_GITHUB_TOKEN_CACHE=0` leaves it off.
pub fn enable() {
    if std::env::var("TOPICS_GITHUB_TOKEN_CACHE").as_deref() != Ok("0") {
        SERVER.get_or_init(|| TokenCache::new(Deps::default()));
    }
}

/// The server's cache, once enabled.
pub fn server() -> Option<&'static TokenCache> {
    SERVER.get()
}

/// The environment of one call of `argv`, for blocking code.
pub fn auth_for<S: AsRef<str>>(argv: &[S]) -> Auth {
    server().map_or(Auth::Plain, |cache| cache.auth_for(argv))
}

pub fn retry<S: AsRef<str>>(argv: &[S], used: &Auth, code: i64, stderr: &str) -> Option<Auth> {
    server()?.retry(argv, used, code, stderr)
}

/// [`auth_for`] off the async workers.
pub async fn auth_for_async<S: AsRef<str>>(argv: &[S]) -> Auth {
    if server().is_none() {
        return Auth::Plain;
    }
    let argv: Vec<String> = argv.iter().map(|a| a.as_ref().to_string()).collect();
    tokio::task::spawn_blocking(move || auth_for(&argv)).await.unwrap_or(Auth::Plain)
}

/// [`retry`] off the async workers.
pub async fn retry_async<S: AsRef<str>>(argv: &[S], used: &Auth, code: i64, stderr: &str) -> Option<Auth> {
    if server().is_none() || code == 0 || !is_refusal(stderr) {
        return None;
    }
    let argv: Vec<String> = argv.iter().map(|a| a.as_ref().to_string()).collect();
    let (used, stderr) = (used.clone(), stderr.to_string());
    tokio::task::spawn_blocking(move || retry(&argv, &used, code, &stderr)).await.ok().flatten()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

    const FIRST: &str = "gho_first_token_0000000000000000";
    const SECOND: &str = "gho_second_token_000000000000000";

    struct World {
        seconds: AtomicU64,
        reads: AtomicUsize,
        token: Mutex<&'static str>,
    }

    fn cache(unlocked: bool) -> (Arc<World>, TokenCache) {
        let world = Arc::new(World { seconds: AtomicU64::new(0), reads: AtomicUsize::new(0), token: Mutex::new(FIRST) });
        let start = Instant::now();
        let (w1, w2) = (world.clone(), world.clone());
        let deps = Deps {
            read: Box::new(move || {
                w1.reads.fetch_add(1, Ordering::SeqCst);
                Some(w1.token.lock().unwrap().to_string())
            }),
            now: Box::new(move || start + Duration::from_secs(w2.seconds.load(Ordering::SeqCst))),
            unlocked: Box::new(move || Some(unlocked)),
            in_keychain: Box::new(|| true),
        };
        (world, TokenCache::new(deps))
    }

    fn token(auth: &Auth) -> Option<&str> {
        auth.env().first().map(|(_, v)| *v)
    }

    /// @covers MP-AUTH-02
    // The cache itself, past the ambient-token door `auth_for` keeps.
    #[test]
    fn twenty_calls_in_a_minute_read_it_once() {
        let (world, cache) = cache(true);
        for i in 0..20 {
            world.seconds.store(i * 3, Ordering::SeqCst);
            assert_eq!(token(&cache.get()), Some(FIRST));
        }
        assert_eq!(world.reads.load(Ordering::SeqCst), 1);
        world.seconds.store(TTL.as_secs() + 60, Ordering::SeqCst);
        cache.get();
        assert_eq!(world.reads.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn a_refusal_reads_it_again_but_a_revoked_one_not_on_every_call() {
        let (world, cache) = cache(true);
        cache.get();
        *world.token.lock().unwrap() = SECOND;
        cache.rejected(FIRST);
        assert_eq!(token(&cache.get()), Some(SECOND));
        for _ in 0..20 {
            cache.rejected(SECOND);
            cache.get();
        }
        assert_eq!(world.reads.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn a_locked_keychain_reads_nothing() {
        let (world, cache) = cache(false);
        assert!(matches!(cache.get(), Auth::Locked));
        assert_eq!(world.reads.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn only_gh_and_the_remote_subcommands_of_git_take_it() {
        assert!(takes_token(&["gh", "api", "user"]));
        assert!(takes_token(&["/usr/bin/git", "-C", "/x", "push"]));
        assert!(!takes_token(&["gh", "auth", "status"]));
        assert!(!takes_token(&["git", "status"]));
        assert!(is_refusal("gh: Bad credentials (HTTP 401)"));
        assert!(!is_refusal("HTTP 404: Not Found"));
        assert!(is_refusal("fatal: Authentication failed for 'https://someone@github.com/o/r.git/'"));
        assert!(is_refusal("fatal: Authentication failed for 'https://github.com/o/r.git/'"));
        assert!(!is_refusal("fatal: Authentication failed for 'https://someone@example.com/o/r.git/'"));
    }
}
