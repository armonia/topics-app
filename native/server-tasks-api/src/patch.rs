//! `task-patch.ts`: the body of `PATCH .../tasks/:id`. A field a route cannot
//! apply is a 400 that names it, never ignored.

use serde_json::{json, Map, Value};
use topics_server_core::js;

use crate::call::{str_of, truthy};
use crate::ports::{PortError, Ports};

const PRIORITY_RULE: &str = "priority ammette un intero da 0 a 4"; // allow-italian: the message the route answers

/// `checkConstraintBody` reads these when SQLite refuses a value.
pub(crate) fn status_rule(statuses: &[String]) -> String {
    format!("status ammette uno di: {}", statuses.join(", ")) // allow-italian: the message the route answers
}

type Read = Result<Value, String>;

/// The type as the refusal names it.
fn kind_of(raw: &Value) -> &'static str {
    match raw {
        Value::Null => "null",
        Value::Array(_) => "array",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Object(_) => "object",
    }
}

fn expected(what: &str, raw: &Value) -> Read {
    Err(format!("atteso {what}, ricevuto {}", kind_of(raw))) // allow-italian: the message the route answers
}

fn accept(raw: &Value, fits: bool, what: &str) -> Read {
    if fits {
        Ok(raw.clone())
    } else {
        expected(what, raw)
    }
}

#[derive(Clone, Copy)]
enum Kind {
    Status,
    Priority,
    Text,
    String,
    StringOrNull,
    RefOrNull,
    RefList,
    Number,
    Boolean,
    BooleanOrNull,
    Requires,
    PastIsoUtc,
    Scheduled,
    AutoMergeIntent,
    AskClassOrNull,
    OptionListOrNull,
}

/// Key, where it lands in the service patch, how it is read, and whether an agent may send it.
const FIELDS: &[(&str, &str, Kind, bool)] = &[
    ("status", "status", Kind::Status, true),
    ("priority", "priority", Kind::Priority, true),
    ("assignee", "assignedTo", Kind::StringOrNull, true),
    ("text", "text", Kind::Text, true),
    ("description", "description", Kind::StringOrNull, true),
    ("bar", "bar", Kind::StringOrNull, true),
    ("source", "createdSource", Kind::StringOrNull, true),
    ("createdSource", "createdSource", Kind::StringOrNull, true),
    ("created_source", "createdSource", Kind::StringOrNull, true),
    ("channelTopicId", "channelTopicId", Kind::StringOrNull, false),
    ("channel_topic_id", "channelTopicId", Kind::StringOrNull, false),
    ("kanbanOrder", "kanbanOrder", Kind::Number, false),
    ("dueDate", "dueDate", Kind::StringOrNull, false),
    ("scheduled", "scheduled", Kind::Scheduled, true),
    ("wakeAt", "wakeAt", Kind::StringOrNull, true),
    ("wake_at", "wakeAt", Kind::StringOrNull, true),
    ("outputUrl", "outputUrl", Kind::StringOrNull, true),
    ("output_url", "outputUrl", Kind::StringOrNull, true),
    ("summary", "summary", Kind::String, true),
    ("model", "model", Kind::StringOrNull, false),
    ("topicsRouting", "topicsRouting", Kind::BooleanOrNull, false),
    ("machineId", "machineId", Kind::RefOrNull, false),
    ("machine_id", "machineId", Kind::RefOrNull, false),
    ("stayLocal", "stayLocal", Kind::Boolean, false),
    ("autoMergeIntent", "autoMergeIntent", Kind::AutoMergeIntent, false),
    ("auto_merge_intent", "autoMergeIntent", Kind::AutoMergeIntent, false),
    ("stayLocalReason", "stayLocalReason", Kind::StringOrNull, false),
    ("blockedByTaskId", "blockedByTaskId", Kind::RefOrNull, true),
    ("blockedByTaskIds", "blockedByTaskIds", Kind::RefList, true),
    ("reuseBlockerContext", "reuseBlockerContext", Kind::Boolean, false),
    ("planFirst", "planFirst", Kind::Boolean, false),
    ("requires", "requires", Kind::Requires, true),
    ("parentTaskId", "parentTaskId", Kind::RefOrNull, false),
    ("parent_task_id", "parentTaskId", Kind::RefOrNull, false),
    ("completedAt", "completedAt", Kind::PastIsoUtc, false),
    ("completed_at", "completedAt", Kind::PastIsoUtc, false),
    ("stage", "stage", Kind::StringOrNull, true),
    ("humanAsk", "humanAsk", Kind::StringOrNull, true),
    ("human_ask", "humanAsk", Kind::StringOrNull, true),
    ("humanAskClass", "humanAskClass", Kind::AskClassOrNull, true),
    ("human_ask_class", "humanAskClass", Kind::AskClassOrNull, true),
    ("humanAskOptions", "humanAskOptions", Kind::OptionListOrNull, true),
    ("human_ask_options", "humanAskOptions", Kind::OptionListOrNull, true),
    ("humanAskOpen", "humanAskOpen", Kind::Boolean, true),
    ("human_ask_open", "humanAskOpen", Kind::Boolean, true),
];

/// Fields a card has that this route does not change: the refusal says where.
const REDIRECTED: &[(&str, &str)] = &[
    ("archived", "la PATCH non archivia. DELETE sulla stessa risorsa archivia, POST .../restore riporta indietro"), // allow-italian
    ("archivedAt", "la PATCH non archivia. DELETE sulla stessa risorsa archivia, POST .../restore riporta indietro"), // allow-italian
    ("id", "l'id di un task non si cambia"),                       // allow-italian
    ("projectId", "il progetto di un task non si cambia da qui"),  // allow-italian
    ("project_id", "il progetto di un task non si cambia da qui"), // allow-italian
    ("createdAt", "campo di sola lettura"),                        // allow-italian
    ("updatedAt", "campo di sola lettura"),                        // allow-italian
    ("dispatchState", "lo stato di dispatch lo scrive il dispatcher"), // allow-italian
    ("deliveryBranch", "il ramo di consegna lo scrive il sistema al passaggio in review"), // allow-italian
    ("landingState", "l'esito del land lo scrive il sistema"),     // allow-italian
];

/// The days since 1970-01-01 of a civil date.
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = y - i64::from(m <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}

/// `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$` as `Date.parse` reads it
/// (a day up to 31 rolls over, `24:00:00` is midnight); `None` otherwise.
fn iso_utc_ms(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if !s.is_ascii() || b.len() < 20 || b[b.len() - 1] != b'Z' {
        return None;
    }
    let digits = |from: usize, to: usize| -> Option<i64> {
        let part = s.get(from..to)?;
        part.bytes().all(|c| c.is_ascii_digit()).then(|| part.parse().ok()).flatten()
    };
    if b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let (y, mo, d) = (digits(0, 4)?, digits(5, 7)?, digits(8, 10)?);
    let (h, mi, sec) = (digits(11, 13)?, digits(14, 16)?, digits(17, 19)?);
    let milli = match &s[19..s.len() - 1] {
        "" => 0,
        frac => {
            let n = frac.strip_prefix('.').filter(|f| (1..=3).contains(&f.len()) && f.bytes().all(|c| c.is_ascii_digit()))?;
            n.parse::<i64>().ok()? * 10_i64.pow(3 - n.len() as u32)
        }
    };
    let midnight = h == 24 && mi == 0 && sec == 0 && milli == 0;
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || (h > 23 && !midnight) || mi > 59 || sec > 59 {
        return None;
    }
    Some((days_from_civil(y, mo, 1) + d - 1) * 86_400_000 + h * 3_600_000 + mi * 60_000 + sec * 1000 + milli)
}

struct Reader<'a> {
    ports: &'a dyn Ports,
    statuses: &'a [String],
    ask_classes: &'a [String],
}

impl Reader<'_> {
    fn read(&self, kind: Kind, raw: &Value) -> Result<Read, PortError> {
        Ok(match kind {
            Kind::String => accept(raw, raw.is_string(), "string"),
            Kind::StringOrNull => accept(raw, raw.is_string() || raw.is_null(), "string o null"),
            Kind::Number => accept(raw, raw.is_number(), "number"),
            Kind::Boolean => accept(raw, raw.is_boolean(), "boolean"),
            Kind::BooleanOrNull => accept(raw, raw.is_boolean() || raw.is_null(), "boolean o null"),
            Kind::RefOrNull => match raw {
                Value::Null => Ok(Value::Null),
                Value::String(s) => Ok(if s.is_empty() { Value::Null } else { raw.clone() }),
                _ => expected("id (string) o null", raw),
            },
            Kind::RefList => accept(raw, raw.as_array().is_some_and(|list| list.iter().all(Value::is_string)), "lista di id (string)"), // allow-italian
            Kind::Text => match raw.as_str() {
                None => expected("string", raw),
                Some(s) if js_trim(s).is_empty() => Err("il titolo non può essere vuoto".into()), // allow-italian
                Some(_) => Ok(raw.clone()),
            },
            Kind::Priority => match raw.as_f64() {
                None => expected("number", raw),
                Some(n) if n.fract() == 0.0 && (0.0..=4.0).contains(&n) => Ok(raw.clone()),
                Some(n) => Err(format!("{PRIORITY_RULE}, ricevuto {}", js::number(n))), // allow-italian
            },
            Kind::Status => match raw.as_str() {
                None => expected("string", raw),
                Some(s) if self.statuses.iter().any(|x| x == s) => Ok(raw.clone()),
                Some(s) => Err(format!("{}, ricevuto \"{s}\"", status_rule(self.statuses))), // allow-italian
            },
            Kind::AutoMergeIntent => match raw.as_str() {
                None => expected("string", raw),
                Some("board" | "yes" | "no") => Ok(raw.clone()),
                Some(v) => Err(format!("expected one of: board, yes, no, got \"{v}\"")),
            },
            Kind::AskClassOrNull => {
                if raw.is_null() {
                    Ok(Value::Null)
                } else {
                    let class = self.ports.parse_ask_class(raw.clone())?;
                    if truthy(&class) {
                        Ok(class)
                    } else {
                        Err(format!("expected one of: {}", self.ask_classes.join(", ")))
                    }
                }
            }
            // The answers beside a `human_ask`; `ask_options_refusal` judges how many and how long.
            Kind::OptionListOrNull => {
                if raw.is_null() || raw.as_array().is_some_and(|list| list.iter().all(Value::is_string)) {
                    Ok(raw.clone())
                } else {
                    Err(format!("expected a list of strings, got {}", kind_of(raw)))
                }
            }
            Kind::Requires => {
                let parsed = self.ports.parse_requires(raw.clone())?;
                if parsed["ok"] == json!(true) {
                    Ok(parsed["value"].clone())
                } else {
                    Err(crate::call::field(&parsed, "error"))
                }
            }
            Kind::PastIsoUtc => match raw.as_str() {
                None => expected("string", raw),
                Some(s) => match iso_utc_ms(s) {
                    None => Err(format!("attesa una data ISO in UTC (2026-07-14T09:30:00.000Z), ricevuto \"{s}\"")), // allow-italian
                    Some(t) if t <= js::now_ms() => Ok(raw.clone()),
                    Some(_) => Err(format!("una data di chiusura non sta nel futuro, ricevuto \"{s}\"")), // allow-italian
                },
            },
            Kind::Scheduled => self.scheduled(raw)?,
        })
    }

    /// `{ by, at }` or null.
    fn scheduled(&self, raw: &Value) -> Result<Read, PortError> {
        if raw.is_null() {
            return Ok(Ok(Value::Null));
        }
        if !raw.is_object() {
            return Ok(expected("{ by, at } o null", raw));
        }
        let Some(by) = str_of(raw, "by").map(js_trim).filter(|s| !s.is_empty()) else {
            return Ok(Err("scheduled.by: serve un nome".into())); // allow-italian
        };
        let bad = || Ok(Err("scheduled.at: attesa una data ISO o null".into())); // allow-italian
        let at = match raw.get("at") {
            None | Some(Value::Null) => Value::Null,
            Some(Value::String(at)) => {
                let Some(ms) = self.ports.parse_date(json!(at))?.as_f64() else { return bad() };
                if at.is_empty() {
                    Value::Null
                } else {
                    json!(js::iso_time(ms as i64))
                }
            }
            Some(_) => return bad(),
        };
        Ok(Ok(json!({ "by": crate::call::utf16_head(by, 60), "at": at })))
    }
}

/// `String.prototype.trim`: white space and line terminators, BOM included.
pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

/// Keys as `Object.entries` walks them: array indexes first, in order.
fn js_entries(map: &Map<String, Value>) -> Vec<(&String, &Value)> {
    let index = |k: &str| k.parse::<u32>().ok().filter(|n| n.to_string() == k && *n != u32::MAX);
    let mut indexed: Vec<_> = map.iter().filter(|(k, _)| index(k).is_some()).collect();
    indexed.sort_by_key(|(k, _)| index(k));
    indexed.extend(map.iter().filter(|(k, _)| index(k).is_none()));
    indexed
}

const MIN_ASK_OPTIONS: usize = 2;
const MAX_ASK_OPTIONS: usize = 6;
/// UTF-16 units, as `String.length` counts them.
const MAX_ASK_OPTION_CHARS: usize = 200;

/// `askOptionsRefusal`: why these options cannot be kept. `ask` is the `human_ask` of the same call.
fn ask_options_refusal(options: Option<&Value>, ask: Option<&Value>) -> Option<String> {
    let options = options.and_then(Value::as_array)?;
    if ask.and_then(Value::as_str).is_none_or(|a| js_trim(a).is_empty()) {
        return Some("options answer a question: send `human_ask` in the same call".into());
    }
    if !(MIN_ASK_OPTIONS..=MAX_ASK_OPTIONS).contains(&options.len()) {
        return Some(format!("expected {MIN_ASK_OPTIONS} to {MAX_ASK_OPTIONS} answers, got {}", options.len()));
    }
    let unfit = |o: &str| js_trim(o).is_empty() || o.contains('\n') || o.encode_utf16().count() > MAX_ASK_OPTION_CHARS;
    options.iter().filter_map(Value::as_str).any(unfit).then(|| format!("each answer is one line, not empty, at most {MAX_ASK_OPTION_CHARS} characters"))
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Scope {
    Human,
    Agent,
}

pub(crate) enum Parsed {
    Patch(Map<String, Value>),
    /// The body of the 400.
    Refused(Value),
}

/// `parseTaskPatch` and `unapplicableFieldsBody`. `preview` is `acceptPreview`.
pub(crate) fn parse(
    ports: &dyn Ports,
    statuses: &[String],
    ask_classes: &[String],
    body: &Value,
    scope: Scope,
    preview: &dyn Fn(&Value) -> Result<Read, PortError>,
    reserved: &Value,
) -> Result<Parsed, PortError> {
    let mut errors: Vec<(String, String)> = Vec::new();
    let mut patch = Map::new();
    match body.as_object() {
        None => errors.push(("body".into(), format!("expected a JSON object, got {}", kind_of(body)))),
        Some(body) => {
            let reader = Reader { ports, statuses, ask_classes };
            for (key, raw) in js_entries(body) {
                if key == "previewImage" || key == "preview_image" {
                    match preview(raw)? {
                        Ok(value) => {
                            patch.insert("previewImage".into(), value);
                        }
                        Err(reason) => errors.push((key.clone(), reason)),
                    }
                    continue;
                }
                let known = FIELDS.iter().find(|f| f.0 == key);
                let Some(&(_, to, kind, _)) = known.filter(|f| scope == Scope::Human || f.3) else {
                    let reason = match REDIRECTED.iter().find(|r| r.0 == key) {
                        Some((_, redirect)) => redirect,
                        None if known.is_some() => "board field, not applicable from this route",
                        None => "unknown field",
                    };
                    errors.push((key.clone(), reason.to_string()));
                    continue;
                };
                match reader.read(kind, raw)? {
                    Ok(value) => {
                        patch.insert(to.into(), value);
                    }
                    Err(reason) => errors.push((key.clone(), reason)),
                }
            }
            let ask = patch.get("humanAsk").cloned().unwrap_or(Value::Null);
            let raw_class = patch.get("humanAskClass").cloned().unwrap_or(Value::Null);
            let no_class = ports.ask_class_refusal(ask.clone(), raw_class, reserved.clone())?;
            if truthy(&no_class) {
                errors.push(("human_ask_class".into(), crate::call::string(&no_class)));
            }
            let restart = ports.restart_ask_refusal(ask)?;
            if truthy(&restart) {
                errors.push(("human_ask".into(), crate::call::string(&restart)));
            }
            if let Some(reason) = ask_options_refusal(patch.get("humanAskOptions"), patch.get("humanAsk")) {
                errors.push(("human_ask_options".into(), reason));
            }
            // A declaration to this reader, not a fact about the card.
            let open = patch.remove("humanAskOpen").unwrap_or(Value::Null);
            if scope == Scope::Agent {
                let said = |key: &str| patch.get(key).cloned().unwrap_or(Value::Null);
                let unanswered = ports.unanswered_ask_refusal(said("humanAsk"), said("humanAskClass"), said("humanAskOptions"), open)?;
                if truthy(&unanswered) {
                    errors.push(("human_ask_options".into(), crate::call::string(&unanswered)));
                }
            }
        }
    }
    if errors.is_empty() {
        return Ok(Parsed::Patch(patch));
    }
    Ok(Parsed::Refused(json!({
        "error": errors.iter().map(|(f, r)| format!("{f}: {r}")).collect::<Vec<_>>().join("; "),
        "code": "unapplicable_field",
        "fields": errors.iter().map(|(f, _)| f).collect::<Vec<_>>(),
    })))
}

/// `checkConstraintBody`: a CHECK the database refused is the caller's mistake.
pub(crate) fn check_constraint_body(error: &PortError, statuses: &[String]) -> Option<Value> {
    let lower = error.message.to_lowercase();
    let at = lower.find("check constraint failed:");
    if at.is_none() && error.code.as_deref() != Some("SQLITE_CONSTRAINT_CHECK") {
        return None;
    }
    let expr = at.map(|i| lower[i..].trim_start_matches("check constraint failed:")).unwrap_or("");
    let has_word = |word: &str| expr.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).any(|w| w == word);
    let status_in = has_word("status")
        && expr.split("status").skip(1).any(|rest| {
            let rest = rest.trim_start();
            rest.starts_with("in") && rest.split(')').next().is_some_and(|list| list.contains("'todo'"))
        });
    let (message, fields) = if has_word("priority") {
        (PRIORITY_RULE.to_string(), json!(["priority"]))
    } else if status_in {
        (status_rule(statuses), json!(["status"]))
    } else {
        ("valore fuori dal dominio ammesso per questo campo".to_string(), json!([])) // allow-italian
    };
    Some(json!({ "error": message, "code": "invalid_input", "fields": fields }))
}
