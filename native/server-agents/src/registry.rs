//! The agents: who they are (`server/agents/registry.ts`), everything the
//! channel engine's files say about them (`readRegistry` of
//! `routes/agent-config.ts`), what the engine allows them
//! (`agents/permissions.ts`) and their assembled persona (`agents/persona.ts`).
//!
//! `None` means Bun would throw here: the request goes to Bun, which answers
//! with its own words.

use std::collections::HashMap;
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Map, Value};
use unicode_normalization::UnicodeNormalization;

use crate::env::Env;
use crate::{fsx, js};

const PERSONA_FILES: [&str; 2] = ["IDENTITY.md", "SOUL.md"];
const KEYCHAIN_LABEL: &str = "Portachiavi: "; // allow-italian: literal answer of Bun

fn present(value: Option<&Value>) -> Option<&Value> {
    value.filter(|v| !v.is_null())
}

/// A list of objects, as the loops of Bun need it.
fn list(value: Option<&Value>) -> Option<Vec<Map<String, Value>>> {
    match present(value) {
        None => Some(Vec::new()),
        Some(value) => value.as_array()?.iter().map(|item| item.as_object().cloned()).collect(),
    }
}

/// `Object.entries(value ?? {})` of a plain object.
fn object(value: Option<&Value>) -> Option<Map<String, Value>> {
    match present(value) {
        None => Some(Map::new()),
        Some(value) => value.as_object().cloned(),
    }
}

fn engine_file(home: &Path) -> Option<Value> {
    let path = home.join("engine.json");
    if !path.exists() {
        return Some(json!({}));
    }
    fsx::json(&path).filter(|v| !v.is_null())
}

// --- identity ---------------------------------------------------------------

/// A `- **Label:** value` line, the value up to any JavaScript line terminator.
fn field_line(label: &str) -> Regex {
    let line = "[^\\n\\r\\u{2028}\\u{2029}]*";
    pattern(&format!("(?m)^(\\s*[-*]?\\s*\\*\\*{label}:\\*\\*[ \\t]*)({line})"))
}

/// A pattern written here, compiled once.
fn pattern(source: &str) -> Regex {
    Regex::new(source).expect("a pattern of this file")
}

static NAME_LINE: LazyLock<Regex> = LazyLock::new(|| field_line("Name"));
static JOB_LINES: LazyLock<[Regex; 3]> = LazyLock::new(|| ["Creature", "Role", "Job"].map(field_line));
/// The id note after a name, for whoever reads the file.
static ID_NOTE: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i)\s*\(id\s[^)]*\)\s*$"));
/// The leading `+` and everything from `@` of a number.
static NUMBER_FORM: LazyLock<Regex> = LazyLock::new(|| pattern(r"^\+|@[^\n\r\u{2028}\u{2029}]*$"));

/// `parseIdentity` of `shared/agent-identity.ts`: `(name, job)`.
pub fn parse_identity(text: &str) -> (String, String) {
    let field = |line: &Regex| line.captures(text).map(|m| m[2].to_string());
    if let Some(name) = field(&NAME_LINE) {
        let name = js::trim(&ID_NOTE.replace(&name, "")).to_string();
        let job = JOB_LINES.iter().find_map(field).map(|j| js::trim(&j).to_string()).unwrap_or_default();
        return (name, job);
    }
    let lines: Vec<&str> = text.split('\n').collect();
    let Some(heading) = lines.iter().position(|l| js::trim(l).starts_with("# ")) else { return (String::new(), String::new()) };
    let name = js::trim(&js::trim(lines[heading])[2..]).to_string();
    let job = lines[heading + 1..].iter().map(|l| js::trim(l)).find(|l| !l.is_empty()).filter(|l| !l.starts_with('#')).unwrap_or("");
    (name, job.to_string())
}

fn identity(workspace: &str) -> Option<(String, String)> {
    let file = fsx::join(Path::new(workspace), "IDENTITY.md");
    if !file.exists() {
        return Some((String::new(), String::new()));
    }
    Some(parse_identity(&fsx::text(&file).ok()?))
}

// --- /api/agents ------------------------------------------------------------

/// `readAgents`.
pub fn agents(env: &Env) -> Option<Value> {
    let path = env.channels_home.join("engine.json");
    if !path.exists() {
        return Some(json!([]));
    }
    let Some(engine) = fsx::json(&path) else { return Some(json!([])) };
    if engine.is_null() {
        return None;
    }
    let defined = object(engine.get("agents"))?;
    let mut out = Vec::new();
    for (id, def) in js::entries(&defined) {
        let Some(workspace) = def.get("workspace").and_then(Value::as_str) else { continue };
        let workspace = env.expand(workspace);
        let (name, job) = identity(&workspace)?;
        out.push(json!({ "id": id, "name": if name.is_empty() { id.clone() } else { name }, "job": job, "workspace": workspace }));
    }
    Some(Value::Array(out))
}

/// The name of one agent, its id when it has none. As in Bun, the workspace is
/// taken as written here: under a `~` no identity is found, and the id answers.
pub fn name_of(env: &Env, id: &str) -> Option<String> {
    let Some(engine) = fsx::json(&env.channels_home.join("engine.json")) else { return Some(id.to_string()) };
    if engine.is_null() {
        return None;
    }
    let defined = object(engine.get("agents"))?;
    let Some(workspace) = defined.get(id).and_then(|def| def.get("workspace")).and_then(Value::as_str) else { return Some(id.to_string()) };
    let (name, _) = identity(workspace)?;
    Some(if name.is_empty() { id.to_string() } else { name })
}

/// `slugifyAgentId`.
fn agent_id(name: &str) -> String {
    let plain: String = name.nfd().filter(|c| !('\u{300}'..='\u{36f}').contains(c)).collect();
    slug(&plain.to_lowercase())
}

/// Runs of anything but `a-z0-9` become one dash, none at the ends.
pub fn slug(text: &str) -> String {
    text.split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit())).filter(|part| !part.is_empty()).collect::<Vec<_>>().join("-")
}

/// `POST /api/agents`: `Ok` is the new record, `Err` the message of the 400.
/// The caller serializes the calls: `engine.json` has this one writer.
pub fn create(env: &Env, body: &Value) -> Option<Result<Value, String>> {
    // Bun reads the name of `null` inside its own `try`: the engine's words are the answer.
    if body.is_null() {
        return Some(Err("null is not an object (evaluating 'body.name')".into()));
    }
    let given = |key: &str| present(body.get(key)).map(|v| js::string(Some(v))).unwrap_or_default();
    let character = body.get("character").map(|v| js::string(Some(v)));
    let name = js::trim(&given("name")).to_string();
    if name.is_empty() {
        return Some(Err("name required".into()));
    }
    let job = js::trim(&given("job")).to_string();
    if job.is_empty() {
        return Some(Err("job required".into()));
    }
    let id = agent_id(&name);
    if id.is_empty() {
        return Some(Err("name produces no usable id".into()));
    }
    // A name of the object prototype, which Bun found already there.
    if id == "constructor" {
        return Some(Err(format!("agent {id} already exists")));
    }
    let file = env.channels_home.join("engine.json");
    let mut engine = engine_file(&env.channels_home)?;
    let slot = engine.as_object_mut()?.entry("agents").or_insert(Value::Null);
    if slot.is_null() {
        *slot = json!({});
    }
    let defined = slot.as_object_mut()?;
    if js::truthy(defined.get(&id)) {
        return Some(Err(format!("agent {id} already exists")));
    }
    let workspace = fsx::join(&env.agents_root, &id);
    let shown = workspace.to_string_lossy().into_owned();
    defined.insert(id.clone(), json!({ "workspace": shown }));
    let character = character.map(|c| js::trim(&c).to_string()).filter(|c| !c.is_empty());
    let sheet = format!("# {name}\n{job}\n{}", character.map(|c| format!("\n{c}\n")).unwrap_or_default());
    let written = std::fs::create_dir_all(&workspace)
        .and_then(|()| std::fs::write(workspace.join("IDENTITY.md"), sheet))
        .and_then(|()| fsx::safe_write(&file, &format!("{}\n", js::stringify_pretty(&engine)), &env.channels_home));
    Some(match written {
        Ok(()) => Ok(json!({ "id": id, "name": name, "job": job, "workspace": shown })),
        Err(error) => Err(error.to_string()),
    })
}

pub type AccountOwner = Box<dyn Fn(&str) -> String>;

/// `accountToAgent`: which agent owns a channel account. `None` when Bun would
/// throw while building it.
pub fn account_owner(home: &Path) -> Option<AccountOwner> {
    let path = home.join("engine.json");
    let engine = if path.exists() { fsx::json(&path) } else { None };
    let Some(engine) = engine else { return Some(Box::new(|_| String::new())) };
    if engine.is_null() {
        return None;
    }
    let defined = object(engine.get("agents"))?;
    let mut owners: HashMap<String, String> = HashMap::new();
    let mut fallback = String::new();
    let mut first = String::new();
    for (id, def) in js::entries(&defined) {
        if !def.get("workspace").is_some_and(Value::is_string) {
            continue;
        }
        if first.is_empty() {
            first = id.clone();
        }
        match def.get("account") {
            account if js::truthy(account) => {
                if let Some(account) = account.and_then(Value::as_str) {
                    owners.insert(account.to_string(), id.clone());
                }
            }
            _ if fallback.is_empty() => fallback = id.clone(),
            _ => {}
        }
    }
    if fallback.is_empty() {
        fallback = first;
    }
    Some(Box::new(move |account| owners.get(account).unwrap_or(&fallback).clone()))
}

// --- /api/agent-config ------------------------------------------------------

struct Owners {
    by_account: Vec<(Value, String)>,
    fallback: String,
}

impl Owners {
    fn of(&self, account: Option<&Value>) -> &str {
        let found = account.filter(|a| js::truthy(Some(a))).and_then(|a| self.by_account.iter().rev().find(|(key, _)| key == a));
        found.map_or(&self.fallback, |(_, id)| id)
    }
}

/// The template string `${channel}:${chat}`.
fn chat_key(row: &Map<String, Value>) -> String {
    format!("{}:{}", js::string(row.get("channel")), js::string(row.get("chat")))
}

/// What makes two rules rules of one chat: `channel` and `chat`, strictly equal.
fn chat_id(row: &Map<String, Value>) -> (Option<&Value>, Option<&Value>) {
    (row.get("channel"), row.get("chat"))
}

fn account_or_default(row: &Map<String, Value>) -> Value {
    present(row.get("account")).cloned().unwrap_or_else(|| Value::from("default"))
}

fn rule_source(g: &Map<String, Value>) -> String {
    format!(
        "config.json rules.groups (account {}, mention {}, active {})",
        js::string(Some(&account_or_default(g))),
        js::truthy(g.get("mention")),
        js::truthy(g.get("active"))
    )
}

fn put(map: &mut Map<String, Value>, key: &str, value: Option<&Value>) {
    if let Some(value) = value {
        map.insert(key.into(), value.clone());
    }
}

fn token_label(value: Option<&Value>) -> String {
    let token = present(value).map(|v| js::string(Some(v))).unwrap_or_default();
    match token.strip_prefix("keychain:") {
        Some(rest) => format!("{KEYCHAIN_LABEL}{rest}"),
        None => token,
    }
}

/// `readRegistry`: `{ agents, issues, routes }`.
pub fn read(env: &Env) -> Option<Value> {
    let home = &env.channels_home;
    let cfg = fsx::json(&home.join("config.json")).filter(|v| !v.is_null())?;
    let engine = engine_file(home)?;
    let jobs_path = home.join("jobs.json");
    let jobs = if jobs_path.exists() { list(Some(&fsx::json(&jobs_path)?))? } else { Vec::new() };
    let rules = present(cfg.get("rules")).cloned().unwrap_or_else(|| json!({}));
    let groups = list(rules.get("groups"))?;
    let routes = list(rules.get("agents"))?;
    let mut issues = Vec::new();

    let defined = object(engine.get("agents"))?;
    let ids: Vec<String> = js::entries(&defined).into_iter().filter(|(_, def)| js::truthy(def.get("workspace"))).map(|(id, _)| id.clone()).collect();
    let mut owners = Owners { by_account: Vec::new(), fallback: String::new() };
    let mut fallback = None;
    for id in &ids {
        let owned = defined.get(id).and_then(|d| d.get("account"));
        match owned {
            Some(owned) if js::truthy(Some(owned)) => owners.by_account.push((owned.clone(), id.clone())),
            _ if fallback.as_ref().is_none_or(String::is_empty) => fallback = Some(id.clone()),
            _ => {}
        }
    }
    owners.fallback = fallback.or_else(|| ids.first().cloned()).unwrap_or_default();
    let default_agent = owners.fallback.clone();

    let channels = object(cfg.get("channels"))?;
    if ids.len() > 1 {
        for (key, _) in js::entries(&object(channels.get("discord"))?) {
            let account = Value::from(key.as_str());
            if key == "default" || owners.by_account.iter().any(|(owned, _)| *owned == account) {
                continue;
            }
            issues.push(json!({
                "agent": null, "text": format!("account Discord \"{key}\": nessun agente lo dichiara, oggi va a {default_agent}"), // allow-italian: literal answer of Bun
                "type": "source-contradiction", "ref": format!("account:{key}"), "sources": [format!("config.json channels.discord.{key}"), "engine.json agents"],
            }));
        }
    }

    // Which agents follow a chat, read across every agent.
    let mut followers: HashMap<String, Vec<String>> = HashMap::new();
    for g in &groups {
        if g.get("chat").and_then(Value::as_str) == Some("*") {
            continue;
        }
        let agent = owners.of(g.get("account")).to_string();
        let following = followers.entry(chat_key(g)).or_default();
        if !following.contains(&agent) {
            following.push(agent);
        }
    }

    let routed_to = |r: &Map<String, Value>| js::truthy(r.get("agent")) && r.get("agent").and_then(Value::as_str) != Some(&default_agent);
    let routed_to_others: Vec<String> = routes.iter().filter(|r| routed_to(r) && js::truthy(r.get("chat"))).map(chat_key).collect();
    let of_job = |j: &Map<String, Value>| -> Option<String> {
        let run = j.get("run");
        if run.and_then(|r| r.get("kind")).and_then(Value::as_str) != Some("agent") {
            return Some(default_agent.clone());
        }
        match present(run.and_then(|r| r.get("agent"))) {
            None => Some(default_agent.clone()),
            Some(agent) => agent.as_str().map(str::to_string),
        }
    };

    // Read once: every chat is compared with every rule.
    let written: Vec<_> = groups.iter().map(chat_id).collect();
    let mut agents = Vec::new();
    for id in &ids {
        let def = defined.get(id)?;
        let workspace = env.expand(def.get("workspace")?.as_str()?);
        let (name, job) = identity(&workspace)?;
        let mut persona = Map::new();
        for file in PERSONA_FILES {
            let path = fsx::join(Path::new(&workspace), file);
            let content = if path.exists() { fsx::text(&path).ok()? } else { String::new() };
            persona.insert(file.into(), Value::from(content));
        }
        let mut accounts = Vec::new();
        for (channel, v) in js::entries(&channels) {
            if channel == "discord" {
                let bots = object(Some(v))?;
                for (account, bot) in js::entries(&bots) {
                    if owners.of(Some(&Value::from(account.as_str()))) == id {
                        accounts.push(json!({ "channel": channel, "account": account, "token": token_label(bot.get("token")) }));
                    }
                }
            } else if *id == default_agent {
                let token = present(v.get("token")).or_else(|| v.get("store"));
                accounts.push(json!({ "channel": channel, "account": "default", "token": token_label(token) }));
            }
        }
        let routed: Vec<String> = routes.iter().filter(|r| r.get("agent").and_then(Value::as_str) == Some(id) && js::truthy(r.get("chat"))).map(chat_key).collect();
        let chats: Vec<Value> = groups.iter().filter(|g| owners.of(g.get("account")) == id).map(|g| {
            let key = chat_key(g);
            let mut chat = Map::new();
            put(&mut chat, "channel", g.get("channel"));
            put(&mut chat, "chat", g.get("chat"));
            chat.insert("account".into(), account_or_default(g));
            chat.insert("active".into(), js::truthy(g.get("active")).into());
            chat.insert("mention".into(), js::truthy(g.get("mention")).into());
            for list in ["senders", "denied"] {
                chat.insert(list.into(), present(g.get(list)).cloned().unwrap_or_else(|| json!([])));
            }
            chat.insert("hasSystem".into(), js::truthy(g.get("system")).into());
            chat.insert("system".into(), present(g.get("system")).cloned().unwrap_or_else(|| "".into()));
            chat.insert("routed".into(), routed.contains(&key).into());
            let own = chat_id(g);
            let twice = written.iter().filter(|other| **other == own).count() > 1;
            chat.insert("twoAgents".into(), (twice && routed_to_others.contains(&key)).into());
            put(&mut chat, "category", present(g.get("category")));
            chat.insert("followedBy".into(), json!(followers.get(&key).cloned().unwrap_or_else(|| vec![id.clone()])));
            Value::Object(chat)
        }).collect();
        let mut own_jobs = Vec::new();
        for j in jobs.iter().filter(|j| of_job(j).as_deref() == Some(id)) {
            let (run, when) = (j.get("run"), j.get("schedule"));
            let mut out = Map::new();
            put(&mut out, "id", j.get("id"));
            put(&mut out, "name", j.get("name"));
            out.insert("paused".into(), js::truthy(j.get("paused")).into());
            put(&mut out, "kind", run.and_then(|r| r.get("kind")));
            match when.and_then(|w| w.get("kind")).and_then(Value::as_str) {
                Some("cron") => put(&mut out, "schedule", when.and_then(|w| w.get("expr"))),
                Some("every") => {
                    let every = format!("ogni {} min", js::string(when.and_then(|w| w.get("minutes")))); // allow-italian: literal answer of Bun
                    out.insert("schedule".into(), every.into());
                }
                _ => {
                    out.insert("schedule".into(), present(when.and_then(|w| w.get("at"))).cloned().unwrap_or_else(|| "".into()));
                }
            }
            out.insert("rawSchedule".into(), present(when).cloned().unwrap_or(Value::Null));
            out.insert("model".into(), present(run.and_then(|r| r.get("model"))).cloned().unwrap_or(Value::Null));
            let deliver = j.get("deliver").filter(|d| js::truthy(Some(d))).map(|d| format!("{}:{}", js::string(d.get("channel")), js::string(d.get("chat"))));
            out.insert("deliver".into(), deliver.into());
            own_jobs.push(Value::Object(out));
        }
        let models = if *id == default_agent { present(rules.get("models")).cloned().unwrap_or_else(|| json!({})) } else { json!({}) };
        agents.push(json!({
            "id": id, "name": if name.is_empty() { id.clone() } else { name }, "job": job, "workspace": workspace, "persona": persona,
            "accounts": accounts, "chats": chats, "jobs": own_jobs,
            "model": { "engine": present(engine.get("model")).cloned().unwrap_or(Value::Null), "perChannel": models },
        }));
    }

    // One chat with different rules for different agents.
    let mut by_chat: Vec<(String, Vec<&Map<String, Value>>)> = Vec::new();
    for g in &groups {
        let key = chat_key(g);
        match by_chat.iter_mut().find(|(k, _)| *k == key) {
            Some((_, rows)) => rows.push(g),
            None => by_chat.push((key, vec![g])),
        }
    }
    for (key, rows) in &by_chat {
        if rows.len() < 2 || key.ends_with(":*") || routes.iter().any(|r| routed_to(r) && chat_key(r) == *key) {
            continue;
        }
        let differs = |g: &&&Map<String, Value>| g.get("mention") != rows[0].get("mention") || g.get("active") != rows[0].get("active");
        let other = rows.iter().find(differs);
        let said = if other.is_some() { ", con menzione/attiva diverse" } else { "" }; // allow-italian: literal answer of Bun
        let text = format!("{key}: regola scritta {} volte ({} agenti){said}", rows.len(), ids.len()); // allow-italian: literal answer of Bun
        let mut issue = json!({ "agent": null, "text": text });
        if let Some(other) = other {
            issue["type"] = "source-contradiction".into();
            issue["ref"] = key.as_str().into();
            issue["sources"] = json!([rule_source(rows[0]), rule_source(other)]);
        }
        issues.push(issue);
    }
    for (channel, models) in js::entries(&object(rules.get("models"))?) {
        let models = models.as_object()?;
        let forms: Vec<String> = models.keys().filter(|k| *k != "*").map(|k| NUMBER_FORM.replace_all(k, "").into_owned()).collect();
        let distinct: std::collections::HashSet<&String> = forms.iter().collect();
        if distinct.len() < forms.len() {
            issues.push(json!({
                "agent": default_agent, "text": format!("modelli {channel}: lo stesso numero scritto in più forme"), // allow-italian: literal answer of Bun
                "type": "source-contradiction", "ref": format!("models:{channel}"),
                "sources": [format!("config.json rules.models.{channel}"), "config.json rules.models (same number, another form)"],
            }));
        }
    }
    let implicit: Vec<Value> = jobs
        .iter()
        .filter(|j| {
            let run = j.get("run");
            run.and_then(|r| r.get("kind")).and_then(Value::as_str) == Some("agent") && !js::truthy(run.and_then(|r| r.get("agent")))
        })
        .map(|j| {
            let name = present(j.get("name")).or_else(|| j.get("id"));
            json!({ "id": js::string(j.get("id")), "name": js::string(name) })
        })
        .collect();
    if !implicit.is_empty() {
        let text = format!("{} lavori a orario senza agente scritto (vanno all'agente predefinito)", implicit.len()); // allow-italian: literal answer of Bun
        issues.push(json!({ "agent": default_agent, "text": text, "type": "job-without-agent", "jobs": implicit }));
    }
    // The raw chat to agent overrides, passed through for the channel tree.
    let routes_out: Vec<Value> = routes
        .iter()
        .filter(|r| js::truthy(r.get("channel")) && js::truthy(r.get("chat")))
        .map(|r| {
            let mut out = Map::new();
            for key in ["channel", "chat", "agent"] {
                put(&mut out, key, r.get(key));
            }
            Value::Object(out)
        })
        .collect();
    Some(json!({ "agents": agents, "issues": issues, "routes": routes_out }))
}

// --- permissions ------------------------------------------------------------

fn strings(value: Option<&Value>) -> Vec<Value> {
    value.and_then(Value::as_array).map(|a| a.iter().filter(|v| v.is_string()).cloned().collect()).unwrap_or_default()
}

/// The module `engine.json` names as `policy`, and its text when readable.
fn policy(env: &Env) -> Option<Value> {
    let none = json!({ "path": "", "rules": null });
    let file = env.channels_home.join("engine.json");
    if !file.exists() {
        return Some(none);
    }
    let Some(engine) = fsx::json(&file) else { return Some(none) };
    if engine.is_null() {
        return None;
    }
    let Some(path) = engine.get("policy").and_then(Value::as_str).filter(|p| !p.is_empty()) else { return Some(none) };
    let rules = fsx::text(Path::new(&env.expand(path))).ok();
    Some(json!({ "path": path, "rules": rules }))
}

/// `readAgentPermissions`.
pub fn permissions(env: &Env, agent: &str) -> Option<Value> {
    let policy = policy(env)?;
    let cfg_file = env.channels_home.join("config.json");
    let cfg = if cfg_file.exists() { fsx::json(&cfg_file).unwrap_or_else(|| json!({})) } else { json!({}) };
    if cfg.is_null() {
        return None;
    }
    let mut chats = Vec::new();
    if cfg_file.exists() && env.channels_home.join("engine.json").exists() {
        let registry = read(env);
        let found = registry.as_ref().and_then(|r| r["agents"].as_array()?.iter().find(|a| a["id"].as_str() == Some(agent)));
        for chat in found.and_then(|a| a["chats"].as_array()).into_iter().flatten() {
            if chat.get("chat").and_then(Value::as_str) == Some("*") {
                continue;
            }
            let mut out = Map::new();
            for key in ["channel", "chat", "account", "mention", "senders", "denied"] {
                put(&mut out, key, chat.get(key));
            }
            chats.push(Value::Object(out));
        }
    }
    Some(json!({ "policy": policy, "owners": strings(cfg.get("owners")), "trusted": strings(cfg.get("trusted")), "chats": chats }))
}

// --- persona ----------------------------------------------------------------

fn read_safe(path: &Path) -> String {
    fsx::text(path).map(|t| js::trim(&t).to_string()).unwrap_or_default()
}

/// `Math.round(text.length / 4)`.
fn tokens(text: &str) -> usize {
    (js::length(text) + 2) / 4
}

fn layer(name: &str, content: &str) -> Value {
    json!({ "name": name, "content": content, "tokens": tokens(content) })
}

fn read_all(paths: &[std::path::PathBuf]) -> (String, Vec<Value>) {
    let read: Vec<(String, String)> = paths
        .iter()
        .map(|p| {
            let shown = p.to_string_lossy();
            (shown.rsplit('/').next().unwrap_or_default().to_string(), read_safe(p))
        })
        .collect();
    let files = read.iter().filter(|(_, text)| tokens(text) > 0).map(|(name, text)| json!({ "name": name, "tokens": tokens(text) })).collect();
    let content = read.into_iter().map(|(_, text)| text).filter(|t| !t.is_empty()).collect::<Vec<_>>().join("\n\n");
    (content, files)
}

pub struct PersonaFlags {
    pub walled: bool,
    pub owner: bool,
    pub private: bool,
}

/// The workspace `engine.json` declares for an agent; the inner `None` is an unknown agent.
fn workspace_of(env: &Env, agent: &str) -> Option<Option<(String, Value)>> {
    if agent.is_empty() || !env.channels_home.join("engine.json").exists() {
        return Some(None);
    }
    let engine = engine_file(&env.channels_home)?;
    let def = engine.get("agents").and_then(|a| a.get(agent));
    let workspace = def.and_then(|d| d.get("workspace")).and_then(Value::as_str);
    Some(workspace.map(|w| (env.expand(w), def.and_then(|d| d.get("owner")).cloned().unwrap_or(Value::Null))))
}

/// `assemblePersona`; the inner `None` is `unknown agent`.
pub fn persona(env: &Env, agent: &str, flags: &PersonaFlags) -> Option<Option<Value>> {
    let Some((workspace, owner)) = workspace_of(env, agent)? else { return Some(None) };
    if workspace.is_empty() {
        return Some(None);
    }
    let workspace = Path::new(&workspace);
    let home = &env.channels_home;
    let file = |name: &str| fsx::join(workspace, name);
    let mut profile = read_safe(&home.join("USER.md"));
    if profile.is_empty() {
        profile = read_safe(&file("USER.md"));
    }
    let identity = layer("identity", &read_safe(&file("IDENTITY.md")));
    let mut layers = if flags.walled {
        vec![identity]
    } else {
        let (content, files) = read_all(&[file("SOUL.md"), file("AGENTS.md")]);
        let mut own = layer("agent", &content);
        own["files"] = Value::Array(files);
        let base = env.root.join("runtime").join("agents").join("base").join("SOUL.md");
        vec![layer("base", &read_safe(&base)), layer("rules", &read_safe(&home.join("RULES.md"))), layer("profile", &profile), identity, own]
    };
    if !flags.walled && flags.owner && flags.private {
        let listed = |key: &str| -> Option<Vec<String>> {
            match present(owner.get(key)) {
                None => Some(Vec::new()),
                Some(v) => v.as_array()?.iter().map(|x| x.as_str().map(str::to_string)).collect(),
            }
        };
        let files: Vec<_> = listed("files")?
            .iter()
            .map(|f| if f.starts_with('/') || f.starts_with('~') { env.expand(f).into() } else { file(f) })
            .collect();
        let (content, parts) = read_all(&files);
        let blocks = listed("blocks")?;
        let body = std::iter::once(content.as_str()).chain(blocks.iter().map(|b| js::trim(b))).filter(|t| !t.is_empty()).collect::<Vec<_>>().join("\n\n");
        if !body.is_empty() {
            let mut own = layer("owner", &body);
            own["files"] = Value::Array(parts);
            layers.push(own);
        }
    }
    let text = layers.iter().filter_map(|l| l["content"].as_str()).filter(|c| !c.is_empty()).collect::<Vec<_>>().join("\n\n");
    Some(Some(json!({ "agent": agent, "layers": layers, "text": text })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_in_both_formats() {
        assert_eq!(parse_identity("# Ada\n\nKeeps the books\n"), ("Ada".into(), "Keeps the books".into()));
        assert_eq!(parse_identity("# IDENTITY.md\r\n- **Name:** Ada (id `a`)\r\n- **Role:** books\r\n"), ("Ada".into(), "books".into()));
        assert_eq!(parse_identity("no heading"), (String::new(), String::new()));
    }

    #[test]
    fn an_id_is_plain_ascii() {
        assert_eq!(agent_id("Città  Nuova!"), "citta-nuova");
        assert_eq!(agent_id("***"), "");
    }
}
