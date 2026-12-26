//! The saving-phase hold (`server/services/saving-hold.ts`): a message typed in a
//! chat of a non-work project does not start a turn until its person says so.
//! Writes one state file through the host; no table.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

use chrono::{Datelike, Local, TimeZone, Timelike};
use serde_json::{json, Map, Value};
use topics_server_core::js::stringify;

use crate::ports::{PanelRef, SavingHoldHost};

pub const PROCEED_LABEL: &str = "Procedi";
pub const PANEL_HEADER: &str = "Fase risparmio";
pub const LATER_LABEL: &str = "Lascia per dopo il reset";
const EXPIRED_ANSWER: &str = "Partito alla fine della fase risparmio";
/// The panel is painted under the real bridge tool, so the client draws its form.
pub const PANEL_TOOL_NAME: &str = "mcp__topics__ask_user_question";
/// How many held messages one chat keeps; the oldest go first.
pub const MAX_HELD: usize = 5;
const BOOT_RELEASE_DELAY_MS: i64 = 15_000;
const LONGEST_TIMER_MS: i64 = 2_147_483_000;

/// The phase's end in the device's local time, as `it-IT` writes it.
pub fn format_until(ms: i64) -> String {
    let Some(at) = Local.timestamp_millis_opt(ms).single() else { return "Invalid Date".into() };
    let day = ["lun", "mar", "mer", "gio", "ven", "sab", "dom"][at.weekday().num_days_from_monday() as usize % 7];
    format!("{day} {:02}/{:02} {:02}:{:02}", at.day(), at.month(), at.hour(), at.minute())
}

pub fn panel_question(until: i64, label: &str) -> String {
    format!("Fase risparmio fino a {}: {label} è un progetto non lavorativo. Procedo comunque?", format_until(until))
}

/// What the route does with a composer message.
#[derive(Debug, Clone, PartialEq)]
pub enum Intercept {
    /// Nothing to do: the message goes on as a normal turn.
    Nothing,
    /// Held: answer 202 and start nothing.
    Held { until: i64 },
    /// The row is written but the panel could not be: the turn reuses that row.
    Pass { stored_row: String },
    /// The typed word was a yes: this message starts nothing.
    Released,
}

/// Held bodies on their way out: [`SavingHold::deliver`] sends them in order.
#[derive(Debug, Clone, PartialEq)]
pub struct Release {
    pub session_key: String,
    pub bodies: Vec<String>,
}

#[derive(Default)]
struct State {
    /// Session key to its hold, in the order of the file.
    sessions: Map<String, Value>,
    timers: std::collections::HashMap<String, u64>,
    in_flight: HashSet<String>,
}

pub struct SavingHold {
    host: Arc<dyn SavingHoldHost>,
    file: PathBuf,
    state: Mutex<State>,
}

fn until_of(hold: &Value) -> f64 {
    hold["until"].as_f64().unwrap_or(0.0)
}

fn bodies_of(hold: &Value) -> Vec<String> {
    hold["bodies"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
}

fn has_bodies(hold: &Value) -> bool {
    hold["bodies"].as_array().is_some_and(|b| !b.is_empty())
}

fn panel_of(hold: &Value) -> Option<PanelRef> {
    let id = hold["toolCallId"].as_str().filter(|s| !s.is_empty())?;
    Some(PanelRef { tool_call_id: id.into(), row_id: hold["rowId"].as_str().map(str::to_owned), question: hold["question"].as_str().map(str::to_owned) })
}

impl SavingHold {
    /// Reads the holds of a previous run and gives them their timers back.
    pub fn new(host: Arc<dyn SavingHoldHost>, file: PathBuf) -> Self {
        let hold = Self { host, file, state: Mutex::default() };
        {
            let mut state = hold.state();
            hold.load(&mut state);
            let now = hold.host.now_ms();
            let keys: Vec<String> = state.sessions.keys().cloned().collect();
            for key in keys {
                let Some(entry) = state.sessions.get(&key) else { continue };
                if entry["state"] == "ok" && until_of(entry) <= now as f64 {
                    state.sessions.shift_remove(&key);
                    continue;
                }
                if has_bodies(entry) {
                    let past = until_of(entry) <= now as f64;
                    hold.arm(&mut state, &key, if past { BOOT_RELEASE_DELAY_MS } else { 0 });
                }
            }
        }
        hold
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn load(&self, state: &mut State) {
        let text = match std::fs::read(&self.file) {
            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
            Err(error) => return self.host.log(&format!("state file unreadable, starting empty: {error}")),
        };
        let parsed: Value = match serde_json::from_str(&text) {
            Ok(value) => value,
            Err(error) => return self.host.log(&format!("state file unreadable, starting empty: {error}")),
        };
        for (key, hold) in parsed["sessions"].as_object().into_iter().flatten() {
            if hold["until"].is_number() && hold["bodies"].is_array() && matches!(hold["state"].as_str(), Some("pending" | "later" | "ok")) {
                state.sessions.insert(key.clone(), hold.clone());
            }
        }
    }

    /// Writes the file; `false` when it cannot.
    fn save(&self, state: &mut State) -> bool {
        let now = self.host.now_ms() as f64;
        state.sessions.retain(|_, h| !(h["state"] == "ok" && !has_bodies(h) && until_of(h) <= now));
        // `JSON.stringify(file, null, 2)`.
        let document = json!({ "sessions": state.sessions });
        let written = serde_json::to_string_pretty(&document).map_err(|e| e.to_string()).and_then(|mut text| {
            text.push('\n');
            self.host.write_state_file(&self.file, &text)
        });
        match written {
            Ok(()) => true,
            Err(error) => {
                self.host.log(&format!("state file not written: {error}"));
                false
            }
        }
    }

    fn clear_timer_of(&self, state: &mut State, session: &str) {
        if let Some(timer) = state.timers.remove(session) {
            self.host.clear_timer(timer);
        }
    }

    /// (Re)arms the chat's single timer at its phase's end.
    fn arm(&self, state: &mut State, session: &str, at_least_ms: i64) {
        self.clear_timer_of(state, session);
        let Some(hold) = state.sessions.get(session).filter(|h| has_bodies(h)) else { return };
        let wait = ((until_of(hold) as i64).saturating_sub(self.host.now_ms())).max(at_least_ms).max(0);
        let timer = self.host.set_timer(session, wait.min(LONGEST_TIMER_MS));
        state.timers.insert(session.to_owned(), timer);
    }

    /// A timer set through [`SavingHoldHost::set_timer`] fired.
    pub async fn on_timer(&self, session: &str) {
        let release = {
            let mut state = self.state();
            state.timers.remove(session);
            let Some(until) = state.sessions.get(session).map(until_of) else { return };
            if (self.host.now_ms() as f64) < until {
                self.arm(&mut state, session, 0);
                return;
            }
            self.start_release(&mut state, session, false)
        };
        match release {
            Ok(Some(release)) => self.deliver(release).await,
            Ok(None) => {}
            Err(error) => self.host.log(&format!("release of {session} failed: {error}")),
        }
    }

    /// The part of a release Bun runs before its first `await`.
    fn start_release(&self, state: &mut State, session: &str, proceed: bool) -> Result<Option<Release>, String> {
        if state.in_flight.contains(session) {
            return Ok(None);
        }
        let Some(hold) = state.sessions.get_mut(session) else { return Ok(None) };
        let bodies = bodies_of(hold);
        let was_pending = hold["state"] == "pending";
        let panel = panel_of(hold);
        if proceed {
            hold["state"] = json!("ok");
            hold["bodies"] = json!([]);
        } else {
            state.sessions.shift_remove(session);
        }
        state.in_flight.insert(session.to_owned());
        self.clear_timer_of(state, session);
        self.save(state);
        // A panel nobody answered ends with the phase.
        if let Some(panel) = panel.filter(|_| !proceed && was_pending) {
            if let Err(error) = self.host.settle_panel(session, &panel, EXPIRED_ANSWER) {
                state.in_flight.remove(session);
                return Err(error);
            }
        }
        Ok(Some(Release { session_key: session.to_owned(), bodies }))
    }

    /// Sends the held bodies one after the other.
    pub async fn deliver(&self, release: Release) {
        for body in &release.bodies {
            if let Err(error) = self.host.resend(&release.session_key, body).await {
                self.host.log(&format!("held message of {} not delivered: {error}", release.session_key));
            }
        }
        self.state().in_flight.remove(&release.session_key);
    }

    /// The one question the chat route asks of a composer message. A release, when
    /// there is one, is the caller's to [`SavingHold::deliver`].
    pub fn intercept(&self, session: &str, text: &str, body: &Value, author: Option<&Value>) -> (Intercept, Option<Release>) {
        match self.try_intercept(session, text, body, author) {
            Ok(done) => done,
            Err(error) => {
                self.host.log(&format!("intercept failed, message passes: {error}"));
                (Intercept::Nothing, None)
            }
        }
    }

    fn try_intercept(&self, session: &str, text: &str, body: &Value, author: Option<&Value>) -> Result<(Intercept, Option<Release>), String> {
        let folder = self.host.folder_of(session)?;
        let Some((until, label)) = self.host.saving_verdict(folder.as_deref(), self.host.now_ms())? else {
            return Ok((Intercept::Nothing, None));
        };
        let mut state = self.state();
        if state.sessions.get(session).is_some_and(|h| until_of(h) != until as f64) {
            self.clear_timer_of(&mut state, session);
            state.sessions.shift_remove(session);
        }
        let held = state.sessions.get(session).cloned();
        if held.as_ref().is_some_and(|h| h["state"] == "ok") {
            return Ok((Intercept::Nothing, None));
        }
        if let Some(hold) = held.as_ref().filter(|h| has_bodies(h) && self.host.is_confirm_word(Some(text))) {
            if let Some(panel) = panel_of(hold).filter(|_| hold["state"] == "pending") {
                self.host.settle_panel(session, &panel, PROCEED_LABEL)?;
            }
            let release = self.start_release(&mut state, session, true)?;
            return Ok((Intercept::Released, release));
        }

        // Hold it. The row first: a message that cannot be stored must not be held.
        let key = body["clientMessageId"].as_str().map(crate::goals::js_trim).filter(|k| !k.is_empty());
        let Some(stored) = self.host.store_user_row(session, text, key, author)? else {
            return Ok((Intercept::Nothing, None));
        };
        let mut next = held.unwrap_or_else(|| json!({ "state": "pending", "until": until, "project": label, "toolCallId": null, "rowId": null, "question": null, "bodies": [] }));
        let mut kept = body.as_object().cloned().unwrap_or_default();
        kept.insert("savingStoredRow".into(), json!(stored));
        let mut bodies = bodies_of(&next);
        bodies.push(stringify(&Value::Object(kept)));
        let from = bodies.len().saturating_sub(MAX_HELD);
        next["bodies"] = json!(bodies.split_off(from));
        if next["state"] != "pending" || panel_of(&next).is_none() {
            let id = format!("saving-{}", uuid::Uuid::new_v4());
            let question = panel_question(until, &label);
            let items = json!([{
                "question": question,
                "header": PANEL_HEADER,
                "actions": true,
                "options": [
                    { "label": PROCEED_LABEL, "description": "Avvia il turno con il tuo messaggio e sblocca questa chat fino alla fine della fase." },
                    { "label": LATER_LABEL, "description": "Il messaggio resta in attesa e parte da solo alla fine della fase." },
                ],
            }]);
            let call = json!({
                "id": id, "name": PANEL_TOOL_NAME, "status": "waiting_for_input", "args": { "questions": items },
                "userInputSchema": { "kind": "questions", "questions": items }, "startedAt": self.host.now_ms(),
            });
            let Some(row) = self.host.paint_panel(session, &call)? else {
                return Ok((Intercept::Pass { stored_row: stored }, None));
            };
            next["toolCallId"] = json!(id);
            next["rowId"] = json!(row);
            next["question"] = json!(question);
            next["state"] = json!("pending");
        }
        state.sessions.insert(session.to_owned(), next);
        // A file that cannot be written costs only the restart-proofing.
        self.save(&mut state);
        self.arm(&mut state, session, 0);
        Ok((Intercept::Held { until }, None))
    }

    /// Is this tool call a panel of this module?
    pub fn owns(&self, session: &str, tool_call_id: &str) -> bool {
        self.state().sessions.get(session).is_some_and(|h| h["toolCallId"].as_str() == Some(tool_call_id))
    }

    /// A click on the panel: `proceed`, `later`, or `None` when it names neither.
    pub fn answer(&self, session: &str, tool_call_id: &str, answers: &Map<String, Value>) -> Result<(Option<&'static str>, Option<Release>), String> {
        let mut state = self.state();
        let Some(hold) = state.sessions.get(session).filter(|h| h["toolCallId"].as_str() == Some(tool_call_id)).cloned() else {
            return Ok((None, None));
        };
        let said = answers.values().find_map(Value::as_str);
        let panel = panel_of(&hold);
        // The free-text line of the form: a confirm word there is the same yes.
        if said == Some(PROCEED_LABEL) || self.host.is_confirm_word(said) {
            if let Some(panel) = &panel {
                self.host.settle_panel(session, panel, PROCEED_LABEL)?;
            }
            let release = self.start_release(&mut state, session, true)?;
            return Ok((Some("proceed"), release));
        }
        if said == Some(LATER_LABEL) {
            if let Some(entry) = state.sessions.get_mut(session) {
                entry["state"] = json!("later");
            }
            if let Some(panel) = &panel {
                self.host.settle_panel(session, panel, LATER_LABEL)?;
            }
            self.save(&mut state);
            self.arm(&mut state, session, 0);
            return Ok((Some("later"), None));
        }
        Ok((None, None))
    }

    /// `(state, held messages)` of a chat.
    pub fn peek(&self, session: &str) -> Option<(String, usize)> {
        let state = self.state();
        let hold = state.sessions.get(session)?;
        Some((hold["state"].as_str().unwrap_or_default().to_owned(), bodies_of(hold).len()))
    }

    /// Forgets everything and stops every timer.
    pub fn dispose(&self) {
        let mut state = self.state();
        let keys: Vec<String> = state.timers.keys().cloned().collect();
        for key in keys {
            self.clear_timer_of(&mut state, &key);
        }
        state.sessions.clear();
        state.in_flight.clear();
    }
}
