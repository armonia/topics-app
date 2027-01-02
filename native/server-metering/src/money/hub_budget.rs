//! `server/usage/hub-project-budget.ts`: the usage hub's weekly budgets. The
//! gate reads a snapshot; a hub that is away blocks nobody.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use chrono::{Datelike, Duration, Local, TimeZone};
use serde_json::{Map, Value};
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

use super::js::{self, column_f64, column_opt_f64, filled, num, number};
use super::ports::HubSource;

#[derive(Debug, Clone, PartialEq)]
pub struct HubProject {
    pub name: String,
    /// Substrings of the folder written like Claude Code's project dirs.
    pub match_list: Vec<String>,
    pub budget_pct: f64,
    pub claude_pct: f64,
    /// `set` on the hub, or `default`.
    pub budget_source: String,
    pub client: bool,
}

impl HubProject {
    pub fn to_value(&self) -> Value {
        let mut out = js::object([
            ("name", self.name.as_str().into()),
            ("match", self.match_list.clone().into()),
            ("budgetPct", num(self.budget_pct)),
            ("claudePct", num(self.claude_pct)),
            ("budgetSource", self.budget_source.as_str().into()),
        ]);
        if self.client {
            out.insert("client".into(), true.into());
        }
        Value::Object(out)
    }
}

pub const SNAPSHOT_MAX_AGE_MS: f64 = 15.0 * 60_000.0;
const FRESH_MS: f64 = 60_000.0;
const DEFAULT_BUDGET_PCT: f64 = 10.0;
const DEFAULT_LOW_BUDGET_PCT: f64 = 3.0;
const CHAT_PROJECT_PRIORITY: &str = "bassa";
const CHAT_PROJECT_BUDGET_PCT: u32 = 5;
pub const PASS_TTL_MS: f64 = 60.0 * 60_000.0;

fn finite(v: Option<&Value>) -> Option<f64> {
    let n = match v? {
        Value::Number(n) => n.as_f64()?,
        v @ Value::String(_) => js::to_number(v),
        _ => return None,
    };
    n.is_finite().then_some(n)
}

/// The entries of what JavaScript calls an object, arrays included.
fn entries(v: &Value) -> Vec<(String, &Value)> {
    match v {
        Value::Object(map) => map.iter().map(|(k, v)| (k.clone(), v)).collect(),
        Value::Array(items) => items.iter().enumerate().map(|(i, v)| (i.to_string(), v)).collect(),
        _ => Vec::new(),
    }
}

/// `/api/project-settings` and `/api/live` into the projects and their caps.
pub fn parse_hub_budgets(settings: &Value, live: &Value) -> Vec<HubProject> {
    let projects = entries(&settings["projects"]);
    let normal = finite(settings["defaults"].get("budgetPct")).unwrap_or(DEFAULT_BUDGET_PCT);
    let low = finite(settings["defaults"].get("lowBudgetPct")).unwrap_or(DEFAULT_LOW_BUDGET_PCT);
    let mut order: Vec<String> = Vec::new();
    let mut share: HashMap<String, (f64, Value)> = HashMap::new();
    for row in live["projects"].as_array().into_iter().flatten() {
        if let (Some(name), Some(claude)) = (row["name"].as_str(), finite(row.get("claude"))) {
            if share.insert(name.to_string(), (claude, row["priority"].clone())).is_none() {
                order.push(name.to_string());
            }
        }
    }
    let mut out = Vec::new();
    let mut add = |name: &str, raw: &Value| {
        let own = finite(raw.get("budgetPct")).filter(|own| *own > 0.0);
        let live = share.get(name);
        let priority = raw.get("priority").filter(|p| !p.is_null()).or_else(|| live.map(|(_, p)| p));
        let budget_pct = own.unwrap_or(if priority.is_some_and(|p| p == CHAT_PROJECT_PRIORITY) { low } else { normal });
        if budget_pct <= 0.0 {
            return;
        }
        let mut match_list: Vec<String> = raw["match"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|m| !m.is_empty())
            .map(str::to_string)
            .collect();
        if match_list.is_empty() {
            match_list.push(name.to_string());
        }
        out.push(HubProject {
            name: name.to_string(),
            match_list,
            budget_pct,
            claude_pct: live.map_or(0.0, |(c, _)| *c),
            budget_source: if own.is_some() { "set" } else { "default" }.into(),
            client: raw["client"] == Value::Bool(true),
        });
    };
    for (name, raw) in &projects {
        add(name, raw);
    }
    for name in order.iter().filter(|n| !projects.iter().any(|(p, _)| p == *n)) {
        add(name, &Value::Null);
    }
    out
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Override {
    raised_pct: Option<f64>,
    raised_until: Option<f64>,
    pass_once: f64,
    pass_until: Option<f64>,
}

fn read_override(db: Option<&Connection>, project: &str) -> Option<Override> {
    db?.query_row(
        "SELECT raised_pct, raised_until, pass_once, pass_until FROM hub_budget_overrides WHERE project = ?",
        [project],
        |r| {
            Ok(Override {
                raised_pct: column_opt_f64(r, 0)?,
                raised_until: column_opt_f64(r, 1)?,
                pass_once: column_f64(r, 2)?,
                pass_until: column_opt_f64(r, 3)?,
            })
        },
    )
    .optional()
    .ok()
    .flatten()
}

fn write_override(db: &Connection, project: &str, o: Override) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO hub_budget_overrides (project, raised_pct, raised_until, pass_once, pass_until, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project) DO UPDATE SET raised_pct = excluded.raised_pct, raised_until = excluded.raised_until,
           pass_once = excluded.pass_once, pass_until = excluded.pass_until, updated_at = excluded.updated_at",
        params![project, o.raised_pct, js::bind_opt(o.raised_until), js::bind(o.pass_once), js::bind_opt(o.pass_until), js::iso(js::now_ms())],
    )?;
    Ok(())
}

/// The cap in force now and until when it was raised.
pub fn effective_budget_pct(db: Option<&Connection>, p: &HubProject, now: f64) -> (f64, Option<f64>) {
    match read_override(db, &p.name) {
        Some(Override { raised_pct: Some(pct), raised_until: Some(until), .. }) if now < until => (pct, Some(until)),
        _ => (p.budget_pct, None),
    }
}

/// "Continue this time": the next refused turn passes, for an hour.
pub fn allow_once(db: &Connection, project: &str, now: f64) -> rusqlite::Result<()> {
    let o = read_override(Some(db), project).unwrap_or_default();
    write_override(db, project, Override { pass_once: 1.0, pass_until: Some(now + PASS_TTL_MS), ..o })
}

/// "Raise the cap until the end of the week".
pub fn raise_until(db: &Connection, project: &str, pct: f64, until_ms: f64) -> rusqlite::Result<()> {
    let o = read_override(Some(db), project).unwrap_or_default();
    write_override(db, project, Override { raised_pct: Some(pct), raised_until: Some(until_ms), ..o })
}

/// From when a raised cap asks the person whether it goes on.
pub const RAISE_EXPIRING_MS: f64 = 24.0 * 60.0 * 60_000.0;

/// The moment whose week a renewed raise covers: the expiry of the one in force,
/// once it is near, so that the week after is covered too. Otherwise now: pressing
/// it again and again adds no weeks.
pub fn renewal_from(db: &Connection, project: &str, now: f64) -> f64 {
    let until = read_override(Some(db), project).and_then(|o| o.raised_until);
    until.filter(|until| *until > now && until - now <= RAISE_EXPIRING_MS).unwrap_or(now)
}

/// "Leave it stopped".
pub fn leave_stopped(db: &Connection, project: &str) -> rusqlite::Result<()> {
    write_override(db, project, Override::default())
}

/// Consumes the pass; false when there is none or it expired.
pub fn take_pass(db: Option<&Connection>, project: &str, now: f64) -> bool {
    let Some(db) = db else { return false };
    db.query_row(
        "UPDATE hub_budget_overrides SET pass_once = pass_once - 1 WHERE project = ? AND pass_once > 0 AND pass_until > ? RETURNING pass_once",
        params![project, js::bind(now)],
        |_| Ok(()),
    )
    .is_ok()
}

/// The next step of 5 above the share already used.
pub fn suggested_raise_pct(p: &HubProject) -> f64 {
    (((p.claude_pct.max(p.budget_pct) + 5.0) / 5.0).ceil() * 5.0).min(100.0)
}

/// The refusal an agent reads.
pub fn weekly_budget_refusal(p: &HubProject) -> String {
    [
        format!(
            "In pausa: il progetto {} ha superato il suo budget settimanale ({}% della settimana, budget {}%).",
            p.name,
            number(p.claude_pct),
            number(p.budget_pct)
        ),
        "Si fermano solo i nuovi sottoagenti e i messaggi ai sottoagenti di questo progetto; i turni di una persona, i commenti e i cambi di stato restano liberi.".into(),
        "Decide una persona, dalla striscia nella chat o sulla bacheca, o dall'hub dei consumi:".into(),
        "- Prosegui stavolta (vale per un solo turno, entro un'ora)".into(),
        format!("- Alza il tetto a {}% fino a fine settimana (poi torna da solo al tetto di prima)", number(suggested_raise_pct(p))),
        "- Lascia fermo".into(),
        "Riferisci queste tre scelte a chi ti segue, senza provare a sbloccarti da solo.".into(),
    ]
    .join("\n")
}

/// The next Monday at 00:00 local time.
fn next_monday(now: f64) -> Option<f64> {
    let day = Local.timestamp_millis_opt(now as i64).single()?.date_naive();
    let ahead = match (8 - day.weekday().num_days_from_sunday()) % 7 {
        0 => 7,
        n => n,
    };
    let midnight = (day + Duration::days(i64::from(ahead))).and_hms_opt(0, 0, 0)?;
    // A midnight the clocks skip is read an hour later, as `setHours` does.
    let local = Local.from_local_datetime(&midnight).earliest().or_else(|| Local.from_local_datetime(&(midnight + Duration::hours(1))).earliest())?;
    Some(local.timestamp_millis() as f64)
}

#[derive(Default)]
struct State {
    source: Option<Arc<dyn HubSource>>,
    snapshot: Option<(f64, Vec<HubProject>)>,
    inflight: bool,
}

/// Nothing is read or written until [`HubBudget::configure`] wires a source.
#[derive(Default)]
pub struct HubBudget {
    state: Mutex<State>,
}

/// `Claude Code` names a project dir after its cwd with `/`, `\` and `.` as `-`.
fn as_project_dir(folder: &str) -> String {
    folder.replace(['\\', '/', '.'], "-")
}

/// The project whose name says the most about `folder`: whole folder names
/// before parts of one, then the deepest, then the longest. The home folder is
/// in the path of everything a person has, so a name found inside it (the user
/// name) speaks for the home folder alone.
fn most_specific<'a>(folder: &str, home: &str, projects: &'a [HubProject]) -> Option<&'a HubProject> {
    let folder = folder.trim_end_matches(['/', '\\']);
    let dir = as_project_dir(folder);
    let home = as_project_dir(home.trim_end_matches(['/', '\\']));
    let is_edge = |at: usize| at >= folder.len() || matches!(folder.as_bytes()[at], b'/' | b'\\');
    let below_home = !home.is_empty() && dir.len() > home.len() && dir.starts_with(&home) && is_edge(home.len());
    let mut best: Option<((bool, usize, usize), &HubProject)> = None;
    for project in projects {
        for name in &project.match_list {
            for (start, _) in dir.match_indices(name.as_str()) {
                let end = start + name.len();
                if below_home && end <= home.len() {
                    continue;
                }
                let whole = (start == 0 || is_edge(start) || is_edge(start - 1)) && is_edge(end);
                let score = (whole, end, name.len());
                if best.as_ref().is_none_or(|(top, _)| score > *top) {
                    best = Some((score, project));
                }
            }
        }
    }
    best.map(|(_, project)| project)
}

fn get(source: &dyn HubSource, base: &str, path: &str) -> Result<Value, String> {
    source.get_json(&format!("{base}/api/{path}"))
}

impl HubBudget {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn configure(&self, source: Option<Arc<dyn HubSource>>) {
        *self.lock() = State { source, snapshot: None, inflight: false };
    }

    pub fn set_snapshot(&self, projects: Option<Vec<HubProject>>, at: f64) {
        self.lock().snapshot = projects.map(|p| (at, p));
    }

    fn source(&self) -> Option<(Arc<dyn HubSource>, String)> {
        let source = self.lock().source.clone()?;
        let base = source.base().filter(|b| !b.is_empty())?;
        Some((source, base))
    }

    /// Reads the hub when the snapshot is older than a minute. Blocking; a
    /// failure keeps the last snapshot.
    pub fn refresh(&self, now: f64) {
        {
            let state = self.lock();
            if state.inflight || state.snapshot.as_ref().is_some_and(|(at, _)| now - at < FRESH_MS) {
                return;
            }
        }
        let Some((source, base)) = self.source() else { return };
        self.lock().inflight = true;
        let read = get(&*source, &base, "project-settings").and_then(|s| Ok((s, get(&*source, &base, "live")?)));
        let mut state = self.lock();
        state.inflight = false;
        if let Ok((settings, live)) = read {
            state.snapshot = Some((js::now_ms(), parse_hub_budgets(&settings, &live)));
        }
    }

    /// The snapshot's projects while it is recent enough to be a fact.
    pub fn projects(&self, now: f64) -> Option<Vec<HubProject>> {
        self.lock().snapshot.as_ref().filter(|(at, _)| now - at <= SNAPSHOT_MAX_AGE_MS).map(|(_, p)| p.clone())
    }

    /// The hub project this folder belongs to, by the hub's `match`.
    pub fn project_of_folder(&self, folder: Option<&str>, now: f64) -> Option<HubProject> {
        let projects = self.projects(now)?;
        most_specific(filled(folder)?, &topics_server_core::dirs::home().to_string_lossy(), &projects).cloned()
    }

    pub fn is_client_folder(&self, folder: Option<&str>, now: f64) -> bool {
        self.project_of_folder(folder, now).is_some_and(|p| p.client)
    }

    /// Whether a client's `match` appears in `text` as written.
    pub fn is_client_token(&self, text: Option<&str>, now: f64) -> bool {
        let (Some(text), Some(projects)) = (filled(text), self.projects(now)) else { return false };
        projects.iter().any(|x| x.client && x.match_list.iter().any(|m| text.contains(m)))
    }

    /// The project of `folder` when it is at or past its cap in force.
    pub fn weekly_overrun(&self, folder: Option<&str>, now: f64, db: Option<&Connection>) -> Option<HubProject> {
        let p = self.project_of_folder(folder, now)?;
        let (pct, _) = effective_budget_pct(db, &p, now);
        (p.claude_pct >= pct).then_some(HubProject { budget_pct: pct, ..p })
    }

    /// The end of the Claude week: the hub's pool start plus seven days, or next
    /// Monday 00:00 local.
    pub fn week_end_ms(&self, now: f64) -> f64 {
        if let Some((source, base)) = self.source() {
            if let Ok(doc) = get(&*source, &base, "projects") {
                if let Some(since) = finite(doc["pool"].get("sinceMs")) {
                    let week = 7.0 * 86_400_000.0;
                    let mut end = since + week;
                    while end <= now {
                        end += week;
                    }
                    return end;
                }
            }
        }
        next_monday(now).unwrap_or(now)
    }

    /// Registers a chat's new project: `seeded`, `exists`, `off` or `failed`.
    pub fn seed_chat_project(&self, name: &str) -> &'static str {
        let Some((source, base)) = self.source().filter(|_| !name.is_empty()) else { return "off" };
        let Ok(settings) = get(&*source, &base, "project-settings") else { return "failed" };
        if entries(&settings["projects"]).iter().any(|(k, _)| k == name) {
            return "exists";
        }
        let mut body = Map::new();
        body.insert("name".into(), name.into());
        body.insert("priority".into(), CHAT_PROJECT_PRIORITY.into());
        body.insert("budgetPct".into(), CHAT_PROJECT_BUDGET_PCT.into());
        let body = topics_server_core::js::stringify(&Value::Object(body));
        match source.post_json(&format!("{base}/api/project-settings"), &body) {
            Ok(true) => {
                self.lock().snapshot = None;
                "seeded"
            }
            _ => "failed",
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const HOME: &str = "/Users/ada";

    /// In the order the hub listed them on the day the cap stopped counting.
    fn projects() -> Vec<HubProject> {
        let settings = json!({ "projects": {
            "harbor": { "match": ["harbor"] },
            "harbor-branding": { "match": ["harbor-branding"] },
            "assistant": { "match": ["-Users-ada--claude-assistant"], "budgetPct": 25 },
            "arc": { "match": ["Projects-arc", "Projects/arc"] },
            "monsters": { "match": ["procedural-monsters"] },
        } });
        let live = json!({ "projects": [
            { "name": "topics-app", "claude": 34.6 }, { "name": "ada", "claude": 2.4 }, { "name": "sands", "claude": 14.1 }, { "name": "ledger", "claude": 1 },
        ] });
        parse_hub_budgets(&settings, &live)
    }

    /// @covers USAGE-33
    #[test]
    fn a_folder_spends_the_most_specific_project_and_the_user_name_only_the_home() {
        let projects = projects();
        let of = |folder: &str| most_specific(folder, HOME, &projects).map(|p| p.name.as_str());
        for (folder, want) in [
            ("/Users/ada/Projects/Games/sands", Some("sands")),
            ("/Users/ada/Projects/Games/sands/", Some("sands")),
            ("/Users/ada", Some("ada")),
            ("/Users/ada/Projects/Games/pixel-console", None),
            ("/Users/ada/Projects/Web/harbor-branding", Some("harbor-branding")),
            ("/Users/ada/Projects/Web/harbor", Some("harbor")),
            ("/Users/ada/.claude/assistant", Some("assistant")),
            ("/Users/ada/Projects/arc", Some("arc")),
            ("/Users/ada/Projects/Games/procedural-monsters-demo", Some("monsters")),
            ("/Users/ada/Projects/Topics/topics-app/.claude/worktrees/ledger-fix", Some("topics-app")),
            ("/Users/ada/.topics/worktrees/topics-app/mural-badger", Some("topics-app")),
        ] {
            assert_eq!(of(folder), want, "{folder}");
        }
        assert_eq!(most_specific("C:\\Users\\ada\\work\\sands", "C:\\Users\\ada", &projects).map(|p| p.name.as_str()), Some("sands"));
    }

    /// @covers USAGE-33
    #[test]
    fn the_cap_a_person_raised_counts_for_its_folder() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE hub_budget_overrides (project TEXT PRIMARY KEY, raised_pct REAL, raised_until REAL, pass_once INTEGER, pass_until REAL, updated_at TEXT)").unwrap();
        let hub = HubBudget::default();
        let now = js::now_ms();
        hub.set_snapshot(Some(projects()), now);
        let folder = Some("/srv/ada/games/sands");
        assert_eq!(hub.weekly_overrun(folder, now, Some(&db)).map(|p| p.name), Some("sands".into()), "14.1% on the 10% every project starts with");
        raise_until(&db, "sands", 20.0, now + 1_000.0).unwrap();
        assert_eq!(hub.weekly_overrun(folder, now, Some(&db)), None);
        raise_until(&db, "sands", 12.0, now + 1_000.0).unwrap();
        assert_eq!(hub.weekly_overrun(folder, now, Some(&db)).map(|p| p.budget_pct), Some(12.0));
    }

    /// @covers USAGE-CAP-ANYTIME-01
    #[test]
    fn a_raise_about_to_expire_is_renewed_for_one_week_and_no_more() {
        const DAY: f64 = 86_400_000.0;
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE hub_budget_overrides (project TEXT PRIMARY KEY, raised_pct REAL, raised_until REAL, pass_once INTEGER, pass_until REAL, updated_at TEXT)").unwrap();
        let hub = HubBudget::default();
        let now = js::now_ms();
        let end = hub.week_end_ms(now);
        let eve = end - 0.5 * DAY;
        raise_until(&db, "sands", 20.0, end).unwrap();
        assert_eq!(renewal_from(&db, "sands", end - 3.0 * DAY), end - 3.0 * DAY, "too early to renew");
        let next = hub.week_end_ms(renewal_from(&db, "sands", eve));
        assert!((next - end - 7.0 * DAY).abs() <= DAY / 12.0, "the week after: {end} -> {next}");
        raise_until(&db, "sands", 20.0, next).unwrap();
        assert_eq!(renewal_from(&db, "sands", eve), eve, "a second press adds no week");
        assert_eq!(renewal_from(&db, "nobody", eve), eve);
    }
}
