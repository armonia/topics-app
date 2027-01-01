//! `server/routes/people.ts`: profiles, follows and friendships. The writes are the
//! ones on `follows` and `friendships`; those on `people` stay with Bun, and so
//! does a profile whose GitHub copy has to be fetched again.

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{params, params_from_iter, Connection, Result};

use crate::db::{self, number, text, Privacy};
use crate::{js, Env, Outcome, Reply, Request};

const GITHUB_TTL_MS: i64 = 6 * 60 * 60 * 1000;
const GITHUB_FAILURE_TTL_MS: i64 = 30 * 60 * 1000;

/// One row of `people`.
struct Person {
    id: String,
    display_name: Value,
    email: Value,
    github_login: Value,
    revoked: bool,
}

const PERSON_COLUMNS: &str = "id, display_name, email, github_login, revoked_at";

fn person_of(r: &[Value]) -> Person {
    Person {
        id: text(&r[0]).to_string(),
        display_name: r[1].clone(),
        email: r[2].clone(),
        github_login: r[3].clone(),
        revoked: !r[4].is_null(),
    }
}

/// Who is asking, for one request.
struct Viewer<'a> {
    db: &'a Connection,
    io: Option<String>,
    device_id: Option<&'a str>,
}

impl Viewer<'_> {
    fn is_me(&self, id: &str) -> bool {
        self.io.as_deref() == Some(id)
    }

    /// The live members of my organisations, or of this installation's.
    fn members(&self) -> Vec<String> {
        let mut orgs = self.device_id.and_then(|d| db::resolve_principals(self.db, d).ok()).map(|p| p.orgs).unwrap_or_default();
        if orgs.is_empty() {
            orgs = db::installation_org_id(self.db).into_iter().collect();
        }
        if orgs.is_empty() {
            return Vec::new();
        }
        let sql = format!(
            "SELECT DISTINCT p.id FROM people p JOIN org_members om ON om.person_id = p.id
              WHERE om.org_id IN ({}) AND om.revoked_at IS NULL AND om.local_blocked_at IS NULL AND p.revoked_at IS NULL",
            db::placeholders(orgs.len())
        );
        ids(db::all(self.db, &sql, params_from_iter(orgs)))
    }

    /// Me, who I follow, who follows me, my friends and my co-members.
    fn reachable(&self) -> Vec<String> {
        let mut out = self.members();
        if let Some(io) = &self.io {
            out.push(io.clone());
            out.extend(following(self.db, io));
            out.extend(followers(self.db, io));
            out.extend(relations(self.db, io).into_iter().filter(|e| e.state == "friends").map(|e| e.person));
        }
        let mut seen = std::collections::HashSet::new();
        out.retain(|id| seen.insert(id.clone()));
        out
    }

    /// Those ids, alive, in the order the address book is drawn.
    fn rows(&self, ids: &[String]) -> Vec<Person> {
        if ids.is_empty() {
            return Vec::new();
        }
        let sql = format!(
            "SELECT {PERSON_COLUMNS} FROM people WHERE id IN ({}) AND revoked_at IS NULL ORDER BY display_name COLLATE NOCASE",
            db::placeholders(ids.len())
        );
        db::all(self.db, &sql, params_from_iter(ids)).unwrap_or_default().iter().map(|r| person_of(r)).collect()
    }

    /// `None` means 404: no such row, a revoked person, or a closed profile.
    fn target(&self, id: &str) -> Option<(Person, Privacy)> {
        let row = db::first(self.db, &format!("SELECT {PERSON_COLUMNS} FROM people WHERE id = ?"), [id]).ok()??;
        let row = person_of(&row);
        let privacy = db::privacy(self.db, &row.id);
        (!row.revoked && (self.is_me(&row.id) || privacy.show_profile)).then_some((row, privacy))
    }

    fn follows_edge(&self, from: &str, to: &str) -> bool {
        !from.is_empty() && !to.is_empty() && db::exists(self.db, "SELECT 1 FROM follows WHERE follower_id = ? AND followee_id = ?", [from, to]).unwrap_or(false)
    }

    fn counts(&self, id: &str) -> Value {
        let side = |join: &str, filter: &str| {
            let sql = format!(
                "SELECT COUNT(*) FROM follows f JOIN people p ON p.id = f.{join}
                  WHERE f.{filter} = ? AND p.revoked_at IS NULL AND (p.show_profile != 0 OR p.id = ?)"
            );
            db::count(self.db, &sql, params![id, self.io])
        };
        match (side("follower_id", "followee_id"), side("followee_id", "follower_id")) {
            (Ok(followers), Ok(following)) => json!({ "followers": followers, "following": following }),
            _ => json!({ "followers": 0, "following": 0 }),
        }
    }

    /// One person, with every field the viewer may see and no other.
    fn card(&self, r: &Person, github: Value, privacy: Privacy, with_stats: bool) -> Map<String, Value> {
        let me = self.is_me(&r.id);
        let can_see = |on: bool| me || on;
        let io = self.io.as_deref().filter(|_| !me);
        let last_seen = || {
            db::first(self.db, "SELECT MAX(last_seen_at) FROM devices WHERE person_id = ? AND revoked_at IS NULL", [&r.id])
                .ok()
                .flatten()
                .map_or(Value::Null, |row| row[0].clone())
        };
        let mut card = Map::new();
        let mut put = |key: &str, value: Value| card.insert(key.to_string(), value);
        put("id", r.id.clone().into());
        put("displayName", r.display_name.clone());
        put("email", if can_see(privacy.show_email) { r.email.clone() } else { Value::Null });
        put("githubLogin", r.github_login.clone());
        put("github", github);
        put("stats", if with_stats && can_see(privacy.show_stats) { stats(self.db, &r.id) } else { Value::Null });
        put("counts", if can_see(privacy.show_followers) { self.counts(&r.id) } else { Value::Null });
        put("viewerFollows", io.is_some_and(|io| self.follows_edge(io, &r.id)).into());
        put("followsViewer", io.is_some_and(|io| self.follows_edge(&r.id, io)).into());
        put("lastSeenAt", if can_see(privacy.show_presence) { last_seen() } else { Value::Null });
        put("isMe", me.into());
        card
    }

    fn visible_cards(&self, ids: &[String], with_stats: bool) -> Vec<Map<String, Value>> {
        self.rows(ids)
            .iter()
            .map(|r| (r, db::privacy(self.db, &r.id)))
            .filter(|(r, privacy)| self.is_me(&r.id) || privacy.show_profile)
            .map(|(r, privacy)| self.card(r, self.cached_github(&r.github_login), privacy, with_stats))
            .collect()
    }

    /// The GitHub copy this server already has: never the network.
    fn cached_github(&self, login: &Value) -> Value {
        let login = text(login);
        if login.is_empty() {
            return Value::Null;
        }
        github_row(self.db, login).filter(|r| !r.fetched_at.is_null()).map_or(Value::Null, |r| r.profile)
    }

    /// One person from a follower list: cached face only.
    fn entry(&self, r: &Person) -> Value {
        let me = self.is_me(&r.id);
        json!({
            "id": r.id,
            "displayName": r.display_name,
            "githubLogin": r.github_login,
            "github": self.cached_github(&r.github_login),
            "viewerFollows": !me && self.io.as_deref().is_some_and(|io| self.follows_edge(io, &r.id)),
            "isMe": me,
        })
    }
}

fn ids(rows: Result<Vec<Vec<Value>>>) -> Vec<String> {
    rows.unwrap_or_default().iter().map(|r| text(&r[0]).to_string()).collect()
}

fn followers(db: &Connection, id: &str) -> Vec<String> {
    ids(db::all(
        db,
        "SELECT f.follower_id FROM follows f JOIN people p ON p.id = f.follower_id
          WHERE f.followee_id = ? AND p.revoked_at IS NULL ORDER BY f.created_at DESC",
        [id],
    ))
}

fn following(db: &Connection, id: &str) -> Vec<String> {
    ids(db::all(
        db,
        "SELECT f.followee_id FROM follows f JOIN people p ON p.id = f.followee_id
          WHERE f.follower_id = ? AND p.revoked_at IS NULL ORDER BY f.created_at DESC",
        [id],
    ))
}

/// `server/lib/person-stats.ts`.
fn stats(db: &Connection, person_id: &str) -> Value {
    let read = || -> Result<Value> {
        let p = db::first(db, "SELECT COUNT(*), MAX(timestamp) FROM messages WHERE role = 'user' AND author_person_id = ?", [person_id])?;
        let u = db::first(
            db,
            "SELECT COALESCE(SUM(a.usage_prompt_tokens), 0), COALESCE(SUM(a.usage_completion_tokens), 0), COALESCE(SUM(a.cost_cents), 0)
               FROM messages a JOIN messages u ON u.id = a.parent_id
              WHERE a.role = 'assistant' AND u.role = 'user' AND u.author_person_id = ?",
            [person_id],
        )?;
        let cell = |row: &Option<Vec<Value>>, i: usize| row.as_ref().map_or_else(|| Value::from(0), |r| js::number(number(&r[i])));
        Ok(json!({
            "prompts": cell(&p, 0), "inputTokens": cell(&u, 0), "outputTokens": cell(&u, 1), "costCents": cell(&u, 2),
            "ultimoPrompt": p.as_ref().map_or(Value::Null, |r| r[1].clone()),
        }))
    };
    read().unwrap_or_else(|_| json!({ "prompts": 0, "inputTokens": 0, "outputTokens": 0, "costCents": 0, "ultimoPrompt": null }))
}

// ── The GitHub cache (`server/lib/github-profile.ts`), read only.

struct GitHubRow {
    profile: Value,
    fetched_at: Value,
    failed_at: Value,
}

fn github_row(db: &Connection, login: &str) -> Option<GitHubRow> {
    let r = db::first(
        db,
        "SELECT login, name, avatar_url, html_url, bio, company, location, blog, twitter_username,
                public_repos, followers, fetched_at, failed_at
           FROM github_profiles WHERE lower(login) = lower(?)",
        [login],
    )
    .ok()??;
    let keys = ["login", "name", "avatarUrl", "htmlUrl", "bio", "company", "location", "blog", "twitterUsername", "publicRepos", "followers", "fetchedAt"];
    let profile = keys.iter().zip(&r).map(|(k, v)| (k.to_string(), v.clone())).collect::<Map<_, _>>();
    Some(GitHubRow { profile: Value::Object(profile), fetched_at: r[11].clone(), failed_at: r[12].clone() })
}

/// `loginValido`: letters, digits and single inner hyphens, 39 at most.
fn login_is_valid(login: &str) -> bool {
    (1..=39).contains(&login.len())
        && !login.starts_with('-')
        && !login.ends_with('-')
        && !login.contains("--")
        && login.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// What `profiloGitHub` answers without the network; `None` when it would ask GitHub.
fn github_without_network(db: &Connection, login: &Value, now_ms: i64) -> Option<Value> {
    let login = text(login);
    if !login_is_valid(login) {
        return Some(Value::Null);
    }
    let row = github_row(db, login)?;
    let younger = |at: &Value, ttl: i64| now_ms as f64 - number(at) < ttl as f64;
    if !row.fetched_at.is_null() {
        younger(&row.fetched_at, GITHUB_TTL_MS).then_some(row.profile)
    } else {
        (!row.failed_at.is_null() && younger(&row.failed_at, GITHUB_FAILURE_TTL_MS)).then_some(Value::Null)
    }
}

// ── Friendships (`server/lib/friendships.ts`): the table is written here.

struct Pair {
    other: String,
    state: String,
    created: f64,
    decided: Value,
    mine: bool,
}

struct Edge {
    person: String,
    state: &'static str,
    since: f64,
}

fn pair_of(r: &[Value]) -> Pair {
    Pair {
        other: text(&r[0]).to_string(),
        state: text(&r[1]).to_string(),
        created: number(&r[2]),
        decided: r[3].clone(),
        mine: number(&r[4]) != 0.0,
    }
}

fn edge(r: &Pair) -> Option<Edge> {
    let answered = if r.decided.is_null() { r.created } else { number(&r.decided) };
    let (state, since) = match (r.state.as_str(), r.mine) {
        ("accepted", _) => ("friends", answered),
        ("pending", true) => ("pending_out", r.created),
        ("pending", false) => ("pending_in", r.created),
        (_, true) => ("declined_out", answered),
        _ => return None,
    };
    Some(Edge { person: r.other.clone(), state, since })
}

/// Both rows of a pair can exist: the strongest reading wins, the first on a tie.
fn strongest<'a>(rows: impl Iterator<Item = &'a Pair>) -> Option<Edge> {
    let rank = |s: &str| match s {
        "friends" => 4,
        "pending_in" => 3,
        "pending_out" => 2,
        _ => 1,
    };
    rows.filter_map(edge).reduce(|best, e| if rank(e.state) > rank(best.state) { e } else { best })
}

fn pair_rows(db: &Connection, me: &str, other: &str) -> Result<Vec<Pair>> {
    let rows = db::all(
        db,
        "SELECT addressee_id, state, created_at, decided_at, 1 FROM friendships WHERE requester_id = ?1 AND addressee_id = ?2
         UNION ALL
         SELECT requester_id, state, created_at, decided_at, 0 FROM friendships WHERE requester_id = ?2 AND addressee_id = ?1",
        [me, other],
    )?;
    Ok(rows.iter().map(|r| pair_of(r)).collect())
}

fn relations(db: &Connection, me: &str) -> Vec<Edge> {
    if me.is_empty() {
        return Vec::new();
    }
    let rows = db::all(
        db,
        "SELECT f.addressee_id, f.state, f.created_at, f.decided_at, 1 FROM friendships f JOIN people p ON p.id = f.addressee_id
          WHERE f.requester_id = ?1 AND p.revoked_at IS NULL
         UNION ALL
         SELECT f.requester_id, f.state, f.created_at, f.decided_at, 0 FROM friendships f JOIN people p ON p.id = f.requester_id
          WHERE f.addressee_id = ?1 AND p.revoked_at IS NULL",
        [me],
    );
    let pairs: Vec<Pair> = rows.unwrap_or_default().iter().map(|r| pair_of(r)).collect();
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<Edge> = pairs
        .iter()
        .filter(|p| seen.insert(p.other.clone()))
        .filter_map(|p| strongest(pairs.iter().filter(|q| q.other == p.other)))
        .collect();
    out.sort_by(|a, b| b.since.total_cmp(&a.since));
    out
}

fn state(db: &Connection, me: &str, other: &str) -> &'static str {
    if me.is_empty() || other.is_empty() || me == other {
        return "none";
    }
    pair_rows(db, me, other).ok().and_then(|rows| strongest(rows.iter())).map_or("none", |e| e.state)
}

#[derive(Clone, Copy)]
enum Gesture {
    Request,
    Accept,
    Decline,
    Cancel,
}

/// The state that holds after the gesture, or the refusal the rule earned.
fn friendship(db: &Connection, gesture: Gesture, me: &str, other: &str, now: i64) -> Reply {
    let said = |s: &str| Reply::json(200, json!({ "state": s }));
    let settled = || said(state(db, me, other));
    if me.is_empty() || other.is_empty() || me == other {
        return match gesture {
            Gesture::Cancel => said("none"),
            _ => Reply::error(400, "cannot befriend yourself"),
        };
    }
    let answer = |new_state: &str| {
        db.execute(
            "UPDATE friendships SET state = ?, decided_at = ? WHERE requester_id = ? AND addressee_id = ?",
            params![new_state, now, other, me],
        )
    };
    let drop_mine = || db.execute("DELETE FROM friendships WHERE requester_id = ? AND addressee_id = ?", [me, other]);
    let act = || -> Result<Reply> {
        if let Gesture::Cancel = gesture {
            db.execute(
                "DELETE FROM friendships
                  WHERE (requester_id = ?1 AND addressee_id = ?2 AND state IN ('pending', 'accepted'))
                     OR (requester_id = ?2 AND addressee_id = ?1 AND state = 'accepted')",
                [me, other],
            )?;
            return Ok(settled());
        }
        let rows = pair_rows(db, me, other)?;
        let mine = rows.iter().find(|r| r.mine).map(|r| r.state.as_str());
        let theirs = rows.iter().find(|r| !r.mine).map(|r| r.state.as_str());
        match gesture {
            Gesture::Request => {
                if mine == Some("accepted") || theirs == Some("accepted") || (theirs != Some("pending") && mine == Some("pending")) {
                    return Ok(settled());
                }
                if theirs == Some("pending") {
                    answer("accepted")?;
                    drop_mine()?;
                    return Ok(settled());
                }
                if mine == Some("declined") {
                    return Ok(Reply::error(409, "that request has already been answered"));
                }
                db.execute(
                    "INSERT OR IGNORE INTO friendships (requester_id, addressee_id, state, created_at) VALUES (?, ?, 'pending', ?)",
                    params![me, other, now],
                )?;
                Ok(settled())
            }
            Gesture::Accept => {
                if rows.iter().any(|r| r.state == "accepted") {
                    return Ok(settled());
                }
                if theirs != Some("pending") {
                    return Ok(Reply::error(409, "no pending friend request from that person"));
                }
                answer("accepted")?;
                drop_mine()?;
                Ok(settled())
            }
            _ => {
                if theirs == Some("declined") {
                    return Ok(settled());
                }
                if theirs != Some("pending") {
                    return Ok(Reply::error(409, "no pending friend request from that person"));
                }
                answer("declined")?;
                Ok(settled())
            }
        }
    };
    act().unwrap_or_else(|_| said("none"))
}

fn answer(reply: Reply) -> Result<Outcome> {
    Ok(Outcome::Answer(reply))
}

pub fn route(db: &Connection, env: &Env, req: &Request) -> Result<Outcome> {
    let viewer = Viewer { db, io: db::acting_person_id(db, req.device_id), device_id: req.device_id };
    let (method, path) = (req.method, req.path);
    let io = viewer.io.as_deref();
    let unknown_caller = || Reply::error(401, "unknown caller");
    let not_found = || Reply::error(404, "Person not found");

    if method == "GET" && path == "/api/people" {
        let with_stats = js::param(req.query, "stats").as_deref() != Some("0");
        // The menu counts who is here among friends and co-members: a follow alone is neither.
        let mates = viewer.members();
        let marked = |mut card: Map<String, Value>| {
            let mate = card["id"].as_str().is_some_and(|id| mates.iter().any(|m| m == id));
            card.insert("sameOrg".into(), mate.into());
            Value::Object(card)
        };
        let people: Vec<Value> = viewer.visible_cards(&viewer.reachable(), with_stats).into_iter().map(marked).collect();
        return answer(Reply::json(200, json!({ "people": people })));
    }

    if path == "/api/friendships" {
        if method != "GET" {
            return Ok(Outcome::Delegate);
        }
        let Some(io) = io else { return answer(unknown_caller()) };
        let every = relations(db, io);
        let bucket = |wanted: &str| -> Vec<Value> {
            let edges: Vec<&Edge> = every.iter().filter(|e| e.state == wanted).collect();
            let ids: Vec<String> = edges.iter().map(|e| e.person.clone()).collect();
            viewer
                .visible_cards(&ids, false)
                .into_iter()
                .map(|mut card| {
                    let since = edges.iter().find(|e| card.get("id").and_then(Value::as_str) == Some(&e.person)).map_or(0.0, |e| e.since);
                    card.insert("since".into(), js::number(since));
                    Value::Object(card)
                })
                .collect()
        };
        return answer(Reply::json(200, json!({
            "friends": bucket("friends"),
            "incoming": bucket("pending_in"),
            "outgoing": bucket("pending_out"),
        })));
    }

    let id = |pattern: &str| js::match_id(path, pattern);
    // An escape Bun cannot decode is left to Bun.
    macro_rules! matched {
        ($pattern:expr) => {
            match id($pattern) {
                Ok(found) => found,
                Err(()) => return Ok(Outcome::Failed),
            }
        };
    }

    let accept = matched!("/api/people/:id/friend/accept");
    let decline = matched!("/api/people/:id/friend/decline");
    if let Some((gesture, other)) = accept.map(|id| (Gesture::Accept, id)).or(decline.map(|id| (Gesture::Decline, id))) {
        if method != "POST" {
            return Ok(Outcome::Delegate);
        }
        let Some(io) = io else { return answer(unknown_caller()) };
        return answer(friendship(db, gesture, io, &other, env.now_ms));
    }

    if let Some(other) = matched!("/api/people/:id/friend") {
        if method != "POST" && method != "DELETE" {
            return Ok(Outcome::Delegate);
        }
        let Some(io) = io else { return answer(unknown_caller()) };
        if method == "DELETE" {
            return answer(friendship(db, Gesture::Cancel, io, &other, env.now_ms));
        }
        let Some((person, _)) = viewer.target(&other) else { return answer(not_found()) };
        return answer(friendship(db, Gesture::Request, io, &person.id, env.now_ms));
    }

    if let Some(other) = matched!("/api/people/:id/follow") {
        if method != "POST" && method != "DELETE" {
            return Ok(Outcome::Delegate);
        }
        let Some(io) = io else { return answer(unknown_caller()) };
        if other == io {
            return answer(Reply::error(400, "cannot follow yourself"));
        }
        // What the caller learns about the target once the write is done.
        let outcome = || {
            let shown = viewer.target(&other).is_some_and(|(p, privacy)| viewer.is_me(&p.id) || privacy.show_followers);
            Reply::json(200, json!({
                "following": viewer.follows_edge(io, &other),
                "counts": if shown { viewer.counts(&other) } else { Value::Null },
            }))
        };
        // Cutting an edge you made is not gated on seeing the other end.
        if method == "DELETE" {
            let _ = db.execute("DELETE FROM follows WHERE follower_id = ? AND followee_id = ?", [io, other.as_str()]);
            return answer(outcome());
        }
        let Some((person, _)) = viewer.target(&other) else { return answer(not_found()) };
        if !io.is_empty() && !person.id.is_empty() && io != person.id {
            let _ = db.execute(
                "INSERT OR IGNORE INTO follows (follower_id, followee_id, created_at) VALUES (?, ?, ?)",
                params![io, person.id, env.now_ms],
            );
        }
        return answer(outcome());
    }

    let list_followers = matched!("/api/people/:id/followers");
    let list_following = matched!("/api/people/:id/following");
    let are_followers = list_followers.is_some();
    if let Some(other) = list_followers.or(list_following) {
        if method != "GET" {
            return Ok(Outcome::Delegate);
        }
        let target = viewer.target(&other).filter(|_| viewer.reachable().contains(&other));
        let Some((person, privacy)) = target else { return answer(not_found()) };
        if !viewer.is_me(&person.id) && !privacy.show_followers {
            return answer(Reply::error(403, "followers are private"));
        }
        let ids = if are_followers { followers(db, &other) } else { following(db, &other) };
        let people: Vec<Value> = viewer
            .rows(&ids)
            .iter()
            .filter(|r| viewer.is_me(&r.id) || db::privacy(db, &r.id).show_profile)
            .map(|r| viewer.entry(r))
            .collect();
        return answer(Reply::json(200, json!({ "people": people })));
    }

    if let Some(other) = matched!("/api/people/:id/privacy") {
        if method != "GET" && method != "PATCH" {
            return Ok(Outcome::Delegate);
        }
        let Some(io) = io else { return answer(unknown_caller()) };
        if other != io {
            return answer(Reply::error(403, "privacy is only visible to its owner"));
        }
        // The change writes `people`, which has other writers in Bun.
        if method == "PATCH" {
            return Ok(Outcome::Delegate);
        }
        return answer(Reply::json(200, json!({ "privacy": db::privacy(db, io).to_json() })));
    }

    let Some(other) = matched!("/api/people/:id") else { return Ok(Outcome::Delegate) };
    let target = viewer.target(&other).filter(|_| viewer.reachable().contains(&other));
    let Some((person, privacy)) = target else { return answer(not_found()) };
    match method {
        "GET" => {
            let github = if text(&person.github_login).is_empty() {
                Value::Null
            } else {
                match github_without_network(db, &person.github_login, env.now_ms) {
                    Some(github) => github,
                    None => match &env.github {
                        Some(github) => github.clone(),
                        None => return Ok(Outcome::RefreshGitHub),
                    },
                }
            };
            let me = viewer.is_me(&person.id);
            let mut card = viewer.card(&person, github, privacy, true);
            card.insert("friendship".into(), state(db, io.unwrap_or(""), &person.id).into());
            if me {
                card.insert("privacy".into(), privacy.to_json());
            }
            answer(Reply::json(200, Value::Object(card)))
        }
        _ => Ok(Outcome::Delegate),
    }
}
