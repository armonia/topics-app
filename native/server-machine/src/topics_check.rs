//! `GET /api/topics-check`: the reading half of `server/services/topics-check.ts`
//! (voices of the kept samples). The round that writes the samples, its proofs
//! and its cures stay in Bun. The sentences are Bun's, word for word.

use jiff::tz::TimeZone;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Map, Value};

use crate::js::{self, num, object};
use crate::time;

const HOUR_MS: f64 = 3_600_000.0;
const SAMPLE_INTERVAL_MS: f64 = 5.0 * 60_000.0;
const BOUNCE_COST_HOURS: f64 = 0.25;

struct Settings {
    card_moves: f64,
    card_moves_window_min: f64,
    total_moves: f64,
    seats_window_hours: f64,
    seats_red_hours: f64,
    checks: usize,
}

fn settings(raw: Option<&str>) -> Settings {
    let o: Value = raw.and_then(|r| serde_json::from_str(r).ok()).unwrap_or(Value::Null);
    let t = |name: &str, default: f64| {
        o.get("thresholds").and_then(|t| t.get(name)).and_then(Value::as_f64).filter(|v| v.is_finite() && *v > 0.0).unwrap_or(default)
    };
    let filled = |c: &Value, k: &str| c.get(k).and_then(Value::as_str).is_some_and(|s| !s.is_empty());
    Settings {
        card_moves: t("cardMoves", 4.0),
        card_moves_window_min: t("cardMovesWindowMin", 60.0),
        total_moves: t("totalMoves", 10.0),
        seats_window_hours: t("seatsWindowHours", 12.0),
        seats_red_hours: t("seatsRedHours", 1.0),
        checks: o.get("checks").and_then(Value::as_array).map_or(0, |list| list.iter().filter(|c| filled(c, "name") && filled(c, "command")).count()),
    }
}

fn cause_text(cause: &str) -> Option<&'static str> {
    Some(match cause {
        "person" => "in attesa di una persona",
        "hung-node" => "il nodo ha preso la corsa e non risponde più (appeso)",
        "chain-parked" => "la catena è bloccata da una card parcheggiata in backlog",
        "offline" => "la card è fissata a una macchina spenta",
        "seats" => "nessuna macchina dà posti",
        "memory" => "il pavimento di memoria tiene ferma la coda",
        "stay-local" => "il pin «solo Mac» tiene la card dove non c'è posto",
        "plan" => "il piano del provider è esaurito: le card non ripartono da sole",
        "spend" => "il tetto di spesa tiene ferma la coda",
        "resources" => "il pavimento di disco o di RAM tiene ferma la coda",
        "attempts" => "tentativi esauriti: la card aspetta che qualcuno la rimetta in coda",
        "parent-idle" => "il genitore è fermo e i sottotask non partono",
        "no-project" => "la card non ha un progetto in cui girare",
        "missed-run" => "la corsa programmata è passata senza partire",
        "working-idle" => "lavorazione ferma: nessun run aperto e nessuna attività da ore",
        "green-unqueued" => "card coi controlli verdi ferme in review senza ordine di unione",
        "unknown" => "nessun turno vivo e nessuna domanda aperta",
        _ => return None,
    })
}

fn fmt_hours(h: f64) -> String {
    format!("{} h", js::text(js::round(h * 10.0) / 10.0))
}

fn list<'a>(value: Option<&'a Value>, key: &str) -> &'a [Value] {
    value.and_then(|v| v.get(key)).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn number(value: &Value, key: &str) -> f64 {
    value.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

fn truthy(value: &Value, key: &str) -> bool {
    value.get(key) == Some(&Value::Bool(true))
}

fn string<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

/// `voice.cause` is `null` while green and absent for a cause with no sentence.
fn voice(id: &str, red: bool, hours: f64, detail: String, cause: Option<Value>) -> Value {
    let mut v = Map::new();
    v.insert("id".into(), id.into());
    v.insert("red".into(), red.into());
    v.insert("hoursLost".into(), num(hours));
    v.insert("detail".into(), detail.into());
    if let Some(cause) = cause {
        v.insert("cause".into(), cause);
    }
    Value::Object(v)
}

/// `voices`: samples in the order of their `at`.
fn voices(samples: &[Value], s: &Settings) -> Value {
    let mut last: Option<&Value> = None;
    for sample in samples {
        if last.is_none_or(|l| number(sample, "at") > number(l, "at")) {
            last = Some(sample);
        }
    }

    // 1. Cards advance.
    let stuck = list(last, "stuck");
    let moves = list(last, "moves");
    let window_ms = s.card_moves_window_min * 60_000.0;
    let mut per_card: std::collections::HashMap<&str, Vec<f64>> = Default::default();
    for m in moves.iter().filter(|m| !truthy(m, "cured")) {
        per_card.entry(string(m, "id")).or_default().push(number(m, "at"));
    }
    let ping_pong: std::collections::HashSet<&str> = per_card
        .iter()
        .filter(|(_, ats)| ats.iter().any(|a| ats.iter().filter(|b| **b >= *a && **b < a + window_ms).count() as f64 >= s.card_moves))
        .map(|(id, _)| *id)
        .collect();
    let to_silent = moves.iter().filter(|m| truthy(m, "silent")).count() as f64 >= s.total_moves;
    let bounces: Vec<&Value> = moves.iter().filter(|m| ping_pong.contains(string(m, "id")) || (to_silent && truthy(m, "silent"))).collect();
    let stuck_hours: f64 = stuck.iter().map(|c| number(c, "hours")).sum();
    let bounce_hours = bounces.len() as f64 * BOUNCE_COST_HOURS;
    let mut parts = Vec::new();
    let mut cause = Some(Value::Null);
    if !stuck.is_empty() {
        let green = stuck.iter().filter(|c| string(c, "cause") == "green-unqueued").count();
        let of_green = if green > 0 { format!(" ({green} verdi da unire)") } else { String::new() }; // allow-italian
        parts.push(format!("{} card ferme{of_green}", stuck.len()));
        // The most common cause; the first seen wins a tie.
        let mut seen: Vec<(&str, usize)> = Vec::new();
        for c in stuck {
            let name = string(c, "cause");
            match seen.iter_mut().find(|(n, _)| *n == name) {
                Some(entry) => entry.1 += 1,
                None => seen.push((name, 1)),
            }
        }
        seen.sort_by_key(|(_, n)| std::cmp::Reverse(*n));
        cause = seen.first().and_then(|(name, _)| cause_text(name)).map(Value::from);
    }
    if !bounces.is_empty() {
        parts.push(format!("{} rimbalzi", bounces.len()));
        // `??=`: an absent cause is replaced too.
        if cause.as_ref().is_none_or(Value::is_null) {
            let silent = bounces.iter().filter(|m| truthy(m, "silent")).count();
            cause = Some(Value::from(if silent * 2 > bounces.len() {
                "le card vengono mandate a una macchina spenta"
            } else {
                "le card rimbalzano fra i nodi: segnala «solo Mac»"
            }));
        }
    }
    let cards_hours = stuck_hours + bounce_hours;
    let cards = voice(
        "cards",
        !parts.is_empty(),
        cards_hours,
        if parts.is_empty() { "le card avanzano".into() } else { format!("{}: {} perse", parts.join(", "), fmt_hours(cards_hours)) },
        cause,
    );

    // 2. Nodes give the seats they promise.
    let window_start = last.map_or(0.0, |l| number(l, "at")) - s.seats_window_hours * HOUR_MS;
    let in_window: Vec<&Value> = samples.iter().filter(|x| number(x, "at") > window_start).collect();
    let mut promised: std::collections::HashMap<&str, f64> = Default::default();
    for sample in &in_window {
        for m in list(Some(sample), "machines") {
            let e = promised.entry(string(m, "id")).or_insert(0.0);
            *e = e.max(number(m, "slots"));
        }
    }
    // (id, samples lost, of which chosen while off)
    let mut lost: Vec<(&str, usize, usize)> = Vec::new();
    for sample in &in_window {
        if number(sample, "todo") + list(Some(sample), "stuck").iter().filter(|c| string(c, "status") != "review").count() as f64 == 0.0 {
            continue;
        }
        for m in list(Some(sample), "machines") {
            let id = string(m, "id");
            let online = truthy(m, "online");
            let emptied = online && m.get("slots").and_then(Value::as_f64) == Some(0.0) && promised.get(id).is_some_and(|p| *p > 0.0);
            let off_chosen = !online && number(m, "cards") > 0.0;
            if !emptied && !off_chosen {
                continue;
            }
            let at = match lost.iter().position(|l| l.0 == id) {
                Some(at) => at,
                None => {
                    lost.push((id, 0, 0));
                    lost.len() - 1
                }
            };
            lost[at].1 += 1;
            lost[at].2 += usize::from(off_chosen);
        }
    }
    let seat_hours = lost.iter().map(|l| l.1).sum::<usize>() as f64 * SAMPLE_INTERVAL_MS / HOUR_MS;
    lost.sort_by_key(|l| std::cmp::Reverse(l.1));
    let seats_red = seat_hours >= s.seats_red_hours;
    let seats_cause = lost.first().filter(|_| seats_red).map(|w| {
        Value::from(if w.2 * 2 > w.1 { "un nodo spento resta fra le macchine scelte" } else { "un nodo ha dichiarato posti e ne dà 0 mentre c'è coda" })
    });
    let seats = voice(
        "seats",
        seats_red,
        seat_hours,
        if seats_red { format!("{} su {} h", fmt_hours(seat_hours), js::text(s.seats_window_hours)) } else { "i nodi danno i posti promessi".into() },
        Some(seats_cause.unwrap_or(Value::Null)),
    );

    // 3. The declared proofs.
    let results = list(last, "checks");
    let red: Vec<&Value> = results.iter().filter(|r| !truthy(r, "ok")).collect();
    let proofs = voice(
        "proofs",
        !red.is_empty(),
        0.0,
        if s.checks == 0 {
            "nessuna prova dichiarata".into()
        } else if !red.is_empty() {
            format!("{} prove su {} rosse", red.len(), results.len())
        } else {
            format!("{} prove verdi", results.len())
        },
        Some(red.first().map_or(Value::Null, |r| {
            let reason = r.get("reason").and_then(Value::as_str).unwrap_or("esce con errore");
            Value::from(format!("{}: {reason}", string(r, "name")))
        })),
    );
    Value::Array(vec![cards, seats, proofs])
}

/// The standing lines of the board choices still paused; none on an old schema.
fn paused_board_notes(db: &Connection, at: i64) -> rusqlite::Result<Vec<String>> {
    let mut stmt = db.prepare(
        "SELECT p.paused_at AS pausedAt, COALESCE(m.name, p.machine_id) AS name FROM topics_check_paused_pins p LEFT JOIN machines m ON m.id = p.machine_id WHERE p.kind = 'board' ORDER BY p.paused_at",
    )?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    rows.map(|row| {
        let (paused_at, name) = row?;
        let h = time::parse_iso(&paused_at).map_or(0.0, |p| (at - p) as f64 / HOUR_MS);
        let hours = if h < 1.0 { "meno di un'ora".to_owned() } else { format!("{} h", js::text(js::round(h))) };
        Ok(format!("«{name}» non risponde: la scelta della board è in pausa da {hours}, la rimetto com'era appena risponde."))
    })
    .collect()
}

fn cures(db: &Connection, reports: &[Value], at: i64) -> Value {
    let keys = |outcome: &str| {
        Value::Array(reports.iter().filter(|r| string(r, "outcome") == outcome).map(|r| r.get("key").cloned().unwrap_or(Value::Null)).collect())
    };
    let mut notes: Vec<String> = Vec::new();
    let standing = paused_board_notes(db, at).unwrap_or_default();
    for note in reports.iter().map(|r| string(r, "note").to_owned()).chain(standing) {
        if !note.is_empty() && !notes.contains(&note) {
            notes.push(note);
        }
    }
    object([("cured", keys("cured")), ("investigated", keys("investigated")), ("capped", keys("capped")), ("notes", Value::from(notes))])
}

/// The newest daily verdict, `old` when it is not today's; a broken row never takes the answer down.
fn daily(db: &Connection, now: i64, zone: &TimeZone) -> Value {
    let row: Option<String> = db
        .query_row("SELECT verdict_json FROM topics_check_daily ORDER BY day DESC LIMIT 1", [], |r| r.get(0))
        .optional()
        .unwrap_or(None);
    let Some(Ok(Value::Object(mut verdict))) = row.map(|r| serde_json::from_str::<Value>(&r)) else { return Value::Null };
    let old = verdict.get("day").and_then(Value::as_str) != Some(time::day_of(now, zone).as_str());
    verdict.insert("old".into(), old.into());
    Value::Object(verdict)
}

pub fn current(db: &Connection, now: i64, zone: &TimeZone) -> rusqlite::Result<Value> {
    let raw: Option<String> = db
        .query_row("SELECT topics_check_json FROM app_settings WHERE id = 1", [], |r| r.get(0))
        .optional()
        .unwrap_or(None)
        .flatten();
    let s = settings(raw.as_deref());
    let last_at: Option<i64> = db.query_row("SELECT MAX(at) AS at FROM topics_check_samples", [], |r| r.get(0))?;
    let oldest = now as f64 - s.seats_window_hours * HOUR_MS - SAMPLE_INTERVAL_MS;
    let mut stmt = db.prepare("SELECT sample_json FROM topics_check_samples WHERE at >= ? ORDER BY at")?;
    let samples = stmt
        .query_map([oldest], |r| r.get::<_, String>(0))?
        .map(|row| serde_json::from_str::<Value>(&row?).map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e))))
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let (state, age) = match last_at {
        None => ("waiting", Value::Null),
        Some(at) => {
            let age = (now - at).max(0);
            (if age as f64 > 2.0 * SAMPLE_INTERVAL_MS { "stale" } else { "live" }, Value::from(age / 60_000))
        }
    };
    let reports = list(samples.last(), "cures");
    Ok(object([
        ("at", last_at.map_or(Value::Null, Value::from)),
        ("state", state.into()),
        ("ageMin", age),
        ("voices", voices(&samples, &s)),
        ("cures", cures(db, reports, now)),
        ("daily", daily(db, now, zone)),
    ]))
}
