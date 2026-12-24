//! `profiloGitHub` (`server/lib/github-profile.ts`): one profile at a time,
//! kept six hours, a failure thirty minutes.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, Connection};

use crate::db;

pub const API: &str = "https://api.github.com";

/// What GitHub answered, to be written.
#[derive(Debug, Clone, PartialEq)]
pub enum Fetched {
    Profile(Value),
    /// The HTTP status, 0 when nothing came back.
    Failed(u16),
}

pub fn login_is_valid(login: &str) -> bool {
    (1..=39).contains(&login.len())
        && !login.starts_with('-')
        && !login.ends_with('-')
        && !login.contains("--")
        && login.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// One call a second with a burst of three, as Bun paces the API.
async fn pace() {
    static TOKENS: Mutex<Option<(f64, Instant)>> = Mutex::new(None);
    let wait = {
        let mut state = TOKENS.lock().unwrap_or_else(|p| p.into_inner());
        let now = Instant::now();
        let (tokens, last) = state.unwrap_or((3.0, now));
        let tokens = (tokens + now.duration_since(last).as_secs_f64()).min(3.0) - 1.0;
        *state = Some((tokens, now));
        Duration::from_secs_f64((-tokens).max(0.0))
    };
    tokio::time::sleep(wait).await;
}

/// Asks `base` for the user. `login` passed [`login_is_valid`].
pub async fn fetch(client: &reqwest::Client, base: &str, login: &str, now_ms: i64) -> Fetched {
    pace().await;
    let sent = client
        .get(format!("{base}/users/{login}"))
        .header("accept", "application/vnd.github+json")
        .header("user-agent", "topics-app")
        .timeout(Duration::from_secs(8))
        .send()
        .await;
    let Ok(response) = sent else { return Fetched::Failed(0) };
    if !response.status().is_success() {
        return Fetched::Failed(response.status().as_u16());
    }
    let Some(j) = response.bytes().await.ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).filter(Value::is_object) else {
        return Fetched::Failed(0);
    };
    let text = |k: &str| j[k].as_str().map(str::to_string);
    let number = |k: &str| if j[k].is_number() { j[k].clone() } else { Value::Null };
    Fetched::Profile(json!({
        "login": text("login").unwrap_or_else(|| login.to_string()),
        "name": text("name"), "avatarUrl": text("avatar_url"), "htmlUrl": text("html_url"),
        "bio": text("bio"), "company": text("company"), "location": text("location"),
        "blog": text("blog"), "twitterUsername": text("twitter_username"),
        "publicRepos": number("public_repos"), "followers": number("followers"),
        "fetchedAt": now_ms,
    }))
}

/// The copy that is still fresh, or `None` when GitHub has to be asked.
pub fn fresh(db: &Connection, login: &str, now_ms: i64) -> Option<Value> {
    if !login_is_valid(login) {
        return Some(Value::Null);
    }
    let row = db::first(db, "SELECT fetched_at, failed_at FROM github_profiles WHERE lower(login) = lower(?)", [login]).ok()??;
    let younger = |at: &Value, ttl: i64| (now_ms as f64 - db::number(at)) < ttl as f64;
    if !row[0].is_null() {
        younger(&row[0], 6 * 60 * 60 * 1000).then(|| cached(db, login))
    } else {
        (!row[1].is_null() && younger(&row[1], 30 * 60 * 1000)).then_some(Value::Null)
    }
}

/// The stored copy, however old; `Null` when there never was one.
pub fn cached(db: &Connection, login: &str) -> Value {
    let row = db::first(
        db,
        "SELECT login, name, avatar_url, html_url, bio, company, location, blog, twitter_username, public_repos, followers, fetched_at
           FROM github_profiles WHERE lower(login) = lower(?) AND fetched_at IS NOT NULL",
        [login],
    );
    let keys = ["login", "name", "avatarUrl", "htmlUrl", "bio", "company", "location", "blog", "twitterUsername", "publicRepos", "followers", "fetchedAt"];
    row.ok().flatten().map_or(Value::Null, |r| Value::Object(keys.iter().zip(r).map(|(k, v)| (k.to_string(), v)).collect()))
}

/// Writes what came back and gives the answer of the route: the new profile, or
/// the old copy after a failure. A cache that cannot be written costs a request.
pub fn store(db: &Connection, login: &str, fetched: &Fetched, now_ms: i64) -> Value {
    match fetched {
        Fetched::Profile(p) => {
            let column = |k: &str| p[k].as_str();
            let count = |k: &str| p[k].as_i64();
            let _ = db.execute(
                "INSERT INTO github_profiles (login, name, avatar_url, html_url, bio, company, location, blog, twitter_username,
                                              public_repos, followers, fetched_at, failed_at, status)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 200)
                 ON CONFLICT(login) DO UPDATE SET
                   name = excluded.name, avatar_url = excluded.avatar_url, html_url = excluded.html_url,
                   bio = excluded.bio, company = excluded.company, location = excluded.location,
                   blog = excluded.blog, twitter_username = excluded.twitter_username,
                   public_repos = excluded.public_repos, followers = excluded.followers,
                   fetched_at = excluded.fetched_at, failed_at = NULL, status = 200",
                params![column("login"), column("name"), column("avatarUrl"), column("htmlUrl"), column("bio"), column("company"), column("location"), column("blog"), column("twitterUsername"), count("publicRepos"), count("followers"), now_ms],
            );
            p.clone()
        }
        Fetched::Failed(status) => {
            let old = cached(db, login);
            let _ = db.execute(
                "INSERT INTO github_profiles (login, fetched_at, failed_at, status) VALUES (?, NULL, ?, ?)
                 ON CONFLICT(login) DO UPDATE SET failed_at = excluded.failed_at, status = excluded.status",
                params![login, now_ms, status],
            );
            old
        }
    }
}
