//! `server/routes/outbound-mail-send.ts`: what happens to a mail after the yes.
//! Every outside thing (CLI, roster, register, trace, timers) is a port.

use std::collections::HashSet;
use std::sync::{Mutex, MutexGuard};

use serde_json::{json, Map, Value};

use super::js;
use super::ledger::{self, message_id_of, pick_chat_mail_row, MailLedger, MailPayload, MailSentRecord, Picked, DEADLINE_DETAIL};
use super::reconcile::{reconcile_mail, ReconcileInput, ReconcileResult, SearchRun, READ_OUTPUT_CHARS, SENT_LOOKBACK_MS};
use crate::ports::{with_db, BoxFuture, CliRequest, MailAccount, MailSendPorts, ResolveError};

const SUBJECT_TRACE_CHARS: usize = 120;
const MAIL_SENDS_CAP: i64 = 2;
/// 1, 5, 15 and 60 minutes.
pub const RECONCILE_RETRY_MS: [i64; 4] = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];

/// A one-line quote of a subject.
pub fn short_subject(subject: &str) -> String {
    let flat = js::trim(&js::collapse(subject)).to_string();
    if js::len(&flat) > SUBJECT_TRACE_CHARS {
        format!("{}...", js::cut(&flat, SUBJECT_TRACE_CHARS))
    } else {
        flat
    }
}

/// The minimal environment a child gets: PATH, HOME, USER and `extra`.
pub fn child_env(search_dirs: &[String], home: &str, user: &str, extra: &[(String, String)]) -> Vec<(String, String)> {
    let mut env = vec![("PATH".to_string(), search_dirs.join(":")), ("HOME".into(), home.into()), ("USER".into(), user.into())];
    for (key, value) in extra {
        match env.iter_mut().find(|(k, _)| k == key) {
            Some(slot) => slot.1 = value.clone(),
            None => env.push((key.clone(), value.clone())),
        }
    }
    env
}

/// The argv of one message, per transport. Never a shell string.
pub fn mail_argv(account: &MailAccount, message: &MailPayload, attachments: &[String]) -> Vec<String> {
    let cc = message.cc.as_deref().filter(|c| !c.is_empty());
    if account.is_exchange() {
        let mut payload = Map::new();
        payload.insert("to".into(), json!(message.to));
        payload.insert("subject".into(), json!(message.subject));
        payload.insert("text".into(), json!(message.body));
        if let Some(cc) = cc {
            payload.insert("cc".into(), json!(cc));
        }
        if !attachments.is_empty() {
            payload.insert("attachments".into(), attachments.iter().map(|p| json!({ "path": p })).collect());
        }
        payload.insert("confirm".into(), json!(true));
        return vec!["mail_send".into(), topics_server_core::js::stringify(&Value::Object(payload))];
    }
    let mut argv: Vec<String> = [&account.name, "gmail", "+send", "--to", &message.to, "--subject", &message.subject, "--body", &message.body]
        .iter()
        .map(|s| s.to_string())
        .collect();
    if let Some(cc) = cc {
        argv.extend(["--cc".to_string(), cc.to_string()]);
    }
    for path in attachments {
        argv.extend(["--attach".to_string(), path.clone()]);
    }
    argv
}

/// Work the caller's timer (or executor) runs later with [`MailSend::run_task`].
#[derive(Debug, Clone)]
pub enum MailTask {
    Reconcile { key: String, attempt: usize },
    Send { payload: Box<MailPayload>, account: MailAccount, key: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MailChatVerdict {
    None,
    Answered,
    Settled,
    Mismatch,
    Empty,
}

impl MailChatVerdict {
    pub fn as_str(self) -> &'static str {
        match self {
            MailChatVerdict::None => "none",
            MailChatVerdict::Answered => "answered",
            MailChatVerdict::Settled => "settled",
            MailChatVerdict::Mismatch => "mismatch",
            MailChatVerdict::Empty => "empty",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SendAnswer {
    pub status: u16,
    pub body: Value,
}

fn answer(status: u16, body: Value) -> SendAnswer {
    SendAnswer { status, body }
}

pub struct MailSendOptions {
    pub cli_timeout_ms: u64,
    /// How long after a cut the sent folder is searched; default the CLI deadline plus 30 s.
    pub reconcile_delay_ms: Option<u64>,
    pub reconcile_retry_ms: Vec<u64>,
}

impl MailSendOptions {
    pub fn new(cli_timeout_ms: u64) -> Self {
        Self { cli_timeout_ms, reconcile_delay_ms: None, reconcile_retry_ms: RECONCILE_RETRY_MS.iter().map(|&ms| ms as u64).collect() }
    }
}

/// The send as a server holds it: nameable by the neighbours, whatever the ports are.
pub type MailSender = MailSend<std::sync::Arc<dyn MailSendPorts>>;

impl<T: MailSendPorts + ?Sized> MailSendPorts for std::sync::Arc<T> {
    fn quiet_skip(&self, what: &str) -> bool {
        (**self).quiet_skip(what)
    }
    fn pick_account(&self, requested: Option<&str>) -> Result<MailAccount, crate::ports::ConfigError> {
        (**self).pick_account(requested)
    }
    fn resolve_cli(&self, value: &str, variable: &str) -> Result<String, ResolveError> {
        (**self).resolve_cli(value, variable)
    }
    fn run_cli<'a>(&'a self, request: CliRequest) -> BoxFuture<'a, crate::ports::CliRun> {
        (**self).run_cli(request)
    }
    fn search_dirs(&self) -> Vec<String> {
        (**self).search_dirs()
    }
    fn env(&self, name: &str) -> Option<String> {
        (**self).env(name)
    }
    fn verify_frozen(&self, frozen: &ledger::FrozenAttachments) -> Result<(), String> {
        (**self).verify_frozen(frozen)
    }
    fn discard_staging(&self, dir: &str) {
        (**self).discard_staging(dir)
    }
    fn confirm_label(&self) -> String {
        (**self).confirm_label()
    }
    fn trace(&self, session_key: &str, line: &str) -> bool {
        (**self).trace(session_key, line)
    }
    fn schedule(&self, task: MailTask, ms: u64, after: Option<BoxFuture<'static, ()>>) {
        (**self).schedule(task, ms, after)
    }
}

pub struct MailSend<P: MailSendPorts> {
    pub ports: P,
    pub ledger: MailLedger,
    options: MailSendOptions,
    /// Two timers of this process on one key do not search at once.
    reconciling: Mutex<HashSet<String>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

struct Held<'a>(&'a Mutex<HashSet<String>>, String);
impl Drop for Held<'_> {
    fn drop(&mut self) {
        lock(self.0).remove(&self.1);
    }
}

fn cli_variable(account: &MailAccount) -> &'static str {
    if account.is_exchange() {
        "TOPICS_MAIL_EDM_CLI"
    } else {
        "TOPICS_MAIL_CLI"
    }
}

impl<P: MailSendPorts> MailSend<P> {
    /// Builds the send and checks at once for mail cut by the last process.
    pub fn new(ports: P, ledger: MailLedger, options: MailSendOptions) -> Self {
        let send = Self { ports, ledger, options, reconciling: Mutex::default() };
        // A database without the register has no mail to recover.
        if let Ok(rows) = send.ledger.recover_at_boot() {
            // A quiet copy of the database holds the primary's cut mails: a check opens a mailbox and may
            // resend. The rows stay `unknown`, for a later boot without the switch.
            if !rows.is_empty() && !send.ports.quiet_skip("check and resend of the mails cut mid-send") {
                for (key, _) in rows {
                    send.schedule_reconcile(key, 0, send.delay_ms(), None);
                }
            }
        }
        send
    }

    fn delay_ms(&self) -> u64 {
        self.options.reconcile_delay_ms.unwrap_or(self.options.cli_timeout_ms + 30_000)
    }

    fn schedule_reconcile(&self, key: String, attempt: usize, ms: u64, after: Option<BoxFuture<'static, ()>>) {
        self.ports.schedule(MailTask::Reconcile { key, attempt }, ms, after);
    }

    pub async fn run_task(&self, task: MailTask) {
        let done = match task {
            MailTask::Reconcile { key, attempt } => self.reconcile(&key, attempt).await,
            MailTask::Send { payload, account, key } => self.send_confirmed(&payload, &account, Some(&key)).await.map(|_| ()),
        };
        if let Err(error) = done {
            eprintln!("[outbound] mail task failed: {error}");
        }
    }

    /// The answer a key already decided gets, whatever leg or retry asks.
    pub fn answer_known(&self, key: &str, hold: Option<&str>) -> Result<SendAnswer, String> {
        let row = self.ledger.registry.get(key)?;
        let Some(row) = row.filter(|r| r.state != "pending" && r.state != "delivering") else {
            let mut body = json!({ "pending": true });
            if let Some(hold) = hold.filter(|h| !h.is_empty()) {
                body["hold"] = json!(hold);
            }
            return Ok(answer(200, body));
        };
        let detail = row.detail;
        Ok(match row.state.as_str() {
            "delivered" => {
                let mut body = json!({ "sent": true });
                // An older detail is still a send.
                if let (Some(target), Ok(Value::Object(record))) = (body.as_object_mut(), serde_json::from_str(detail.as_deref().unwrap_or("{}"))) {
                    target.extend(record);
                }
                answer(200, body)
            }
            "delivery_failed" => answer(502, json!({ "error": detail.unwrap_or_else(|| "the send failed".into()), "code": "send_failed" })),
            "unknown" => answer(200, json!({ "unknown": true, "reason": detail.unwrap_or_else(|| "the server stopped while this mail was being sent".into()) })),
            _ => answer(200, json!({ "refused": true, "reason": detail.unwrap_or_else(|| "the person did not confirm".into()) })),
        })
    }

    fn finish(&self, key: Option<&str>, state: &str, detail: &str) -> Result<(), String> {
        if let Some(key) = key {
            self.ledger.registry.finish(key, state, Some(detail))?;
        }
        Ok(())
    }

    fn request(&self, file: String, argv: Vec<String>, cwd: Option<String>, max_output_chars: Option<usize>) -> CliRequest {
        let env = |name| self.ports.env(name).unwrap_or_default();
        CliRequest { file, argv, env: child_env(&self.ports.search_dirs(), &env("HOME"), &env("USER"), &[]), cwd, timeout_ms: self.options.cli_timeout_ms, max_output_chars }
    }

    /// After the yes, the one road to the CLI. With a key the row is already
    /// `delivering`, and its outcome is written here.
    pub async fn send_confirmed(&self, message: &MailPayload, account: &MailAccount, key: Option<&str>) -> Result<SendAnswer, String> {
        let session = message.session_key.as_str();
        let (name, to) = (account.name.as_str(), message.to.as_str());
        let quoted = short_subject(&message.subject);
        let attached: Vec<String> = message.frozen.files.iter().map(|f| f.path.clone()).collect();
        let dir = message.frozen.dir.as_str();

        // The copies are read again, after the yes and before anything is spawned.
        if let Err(reason) = self.ports.verify_frozen(&message.frozen) {
            self.ports.discard_staging(dir);
            self.finish(key, "not_delivered", &reason)?;
            self.ports.trace(session, &format!("Invio NON partito ({name} a {to}, oggetto \"{quoted}\"): {reason}"));
            return Ok(answer(200, json!({ "refused": true, "reason": reason })));
        }
        let file = match self.ports.resolve_cli(&account.cli, cli_variable(account)) {
            Ok(file) => file,
            Err(ResolveError::Config(error)) => {
                // Past the yes: the person confirmed and nothing left.
                self.ports.discard_staging(dir);
                self.finish(key, "delivery_failed", &error.message)?;
                self.ports.trace(session, &format!("Invio FALLITO ({name} a {to}, oggetto \"{quoted}\"): {}", error.message));
                return Ok(answer(400, json!({ "error": error.message, "code": "outbound_not_configured", "variable": error.variable })));
            }
            Err(ResolveError::Other(message)) => {
                self.finish(key, "delivery_failed", &message)?;
                return Err(message);
            }
        };

        // The child runs where the copies are: the CLI refuses a path outside its cwd.
        let cwd = (!dir.is_empty()).then(|| dir.to_string());
        let run = self.ports.run_cli(self.request(file, mail_argv(account, message, &attached), cwd, None)).await;
        if run.timed_out {
            // It may have sent already: `unknown`, and the sent folder decides.
            let seconds = (self.options.cli_timeout_ms + 500) / 1000;
            let reason = format!("{DEADLINE_DETAIL} {seconds}s: it may have sent the mail");
            if let Some(key) = key {
                self.finish(Some(key), "unknown", &reason)?;
                let then = if account.is_exchange() {
                    "se la trovo la segno come partita, altrimenti non la rimando da solo: questa casella mette la copia negli inviati solo dopo averla spedita"
                } else {
                    "la rimando solo se non risulta partita"
                };
                self.ports.trace(session, &format!("Invio forse partito ({name} a {to}, oggetto \"{quoted}\"): la CLI non ha risposto entro {seconds} secondi. Controllo la posta inviata fra poco: {then}."));
                // The check waits for the real sender to be gone (`drained`).
                self.schedule_reconcile(key.to_string(), 0, self.delay_ms(), run.drained);
            } else {
                self.ports.discard_staging(dir);
                self.ports.trace(session, &format!("Invio forse partito ({name} a {to}, oggetto \"{quoted}\"): la CLI non ha risposto entro {seconds} secondi. Non la rimando da solo."));
            }
            return Ok(answer(200, json!({ "unknown": true, "reason": reason })));
        }
        self.ports.discard_staging(dir);
        if run.exit_code != Some(0) {
            let code = run.exit_code.map_or("null".into(), |c| c.to_string());
            let said = if run.stderr.is_empty() { &run.stdout } else { &run.stderr };
            let failure = format!("the CLI exited {code}: {}", js::cut(js::trim(said), 400));
            self.finish(key, "delivery_failed", &failure)?;
            self.ports.trace(session, &format!("Invio FALLITO ({name} a {to}, oggetto \"{quoted}\"): {failure}"));
            return Ok(answer(502, json!({ "error": failure, "code": "send_failed" })));
        }
        let names = message.frozen.files.iter().map(|f| format!("{} (sha256 {})", f.name, f.short_sha)).collect::<Vec<_>>().join(", ");
        let attachments = if names.is_empty() { String::new() } else { format!(", allegati confermati: {names}") };
        let traced = self.ports.trace(session, &format!("Mail inviata: da {name} a {to}, oggetto \"{quoted}\"{attachments} - riuscito"));
        let record = MailSentRecord { account: name.into(), to: to.into(), subject: quoted, traced, message_id: message_id_of(&run.stdout) };
        let record = serde_json::to_value(record).map_err(|e| e.to_string())?;
        self.finish(key, "delivered", &topics_server_core::js::stringify(&record))?;
        let mut body = json!({ "sent": true });
        if let (Some(target), Value::Object(record)) = (body.as_object_mut(), record) {
            target.extend(record);
        }
        Ok(answer(200, body))
    }

    /// Writes `line` on the card only the first time `what` is told for this row.
    fn tell_once(&self, key: &str, message: &MailPayload, what: &str, line: &str) -> Result<(), String> {
        if self.ledger.registry.mark_told(key, what)? {
            self.ports.trace(&message.session_key, line);
        }
        Ok(())
    }

    /// The sent folder decides what a cut send becomes.
    async fn reconcile(&self, key: &str, attempt: usize) -> Result<(), String> {
        if lock(&self.reconciling).contains(key) {
            return Ok(());
        }
        let Some(entry) = self.ledger.reconcilable(key)? else { return Ok(()) };
        let message = entry.payload;
        let cut = if entry.cut_by_deadline { "la CLI non aveva risposto in tempo mentre la mail partiva" } else { "il server si era fermato mentre la mail partiva" };
        let named = format!("{} a {}, oggetto \"{}\"", message.account, message.to, short_subject(&message.subject));
        if !lock(&self.reconciling).insert(key.to_string()) {
            return Ok(());
        }
        let _held = Held(&self.reconciling, key.to_string());

        let resolved = self.ports.pick_account(Some(&message.account)).map_err(|e| e.message).and_then(|account| {
            match self.ports.resolve_cli(&account.cli, cli_variable(&account)) {
                Ok(file) => Ok((account, file)),
                Err(ResolveError::Config(error)) => Err(error.message),
                Err(ResolveError::Other(message)) => Err(message),
            }
        });
        let (account, file) = match resolved {
            Ok(found) => found,
            Err(reason) => {
                return self.tell_once(key, &message, "no-account", &format!("Invio forse partito ({named}): {cut} e non posso controllare la posta inviata ({reason}). Resta in sospeso: riprovo al prossimo avvio, non la rimando senza controllo."));
            }
        };
        let others = with_db(&*self.ledger.db, |db| ledger::other_sent_mail(db, key, entry.created_at_ms - SENT_LOOKBACK_MS)).map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
        let run = |argv: Vec<String>| -> BoxFuture<'_, SearchRun> {
            let request = self.request(file.clone(), argv, None, Some(READ_OUTPUT_CHARS));
            Box::pin(async move {
                let run = self.ports.run_cli(request).await;
                SearchRun { exit_code: run.exit_code, stdout: run.stdout, stderr: run.stderr, timed_out: run.timed_out }
            })
        };
        let result = reconcile_mail(ReconcileInput { account: &account, payload: &message, created_at_ms: entry.created_at_ms, others: &others, run: &run }).await;
        match result {
            ReconcileResult::Found { id } => {
                let when = if entry.cut_by_deadline { "era partita anche se la CLI non aveva risposto in tempo" } else { "era gia' partita prima del riavvio" };
                let traced = self.ports.trace(&message.session_key, &format!("Mail {named}: {when} (trovata nella posta inviata): non la rimando."));
                let record = MailSentRecord { account: account.name.clone(), to: message.to.clone(), subject: short_subject(&message.subject), traced, message_id: Some(id) };
                let record = serde_json::to_value(record).map_err(|e| e.to_string())?;
                if self.ledger.registry.settle_found(key, &topics_server_core::js::stringify(&record))? {
                    self.ports.discard_staging(&message.frozen.dir);
                }
            }
            ReconcileResult::Absent => {
                if entry.attempts >= MAIL_SENDS_CAP {
                    if !self.ledger.registry.settle(key, "absent after the one resend the server makes by itself")? {
                        return Ok(());
                    }
                    self.ports.discard_staging(&message.frozen.dir);
                    return self.tell_once(key, &message, "settled", &format!("Mail {named}: non risulta partita, ma l'ho gia' rimandata una volta e anche quell'invio si e' interrotto ({cut}). Non la rimando ancora da sola: se serve, chiedila di nuovo."));
                }
                if !self.ledger.registry.resume(key, MAIL_SENDS_CAP)? {
                    return Ok(());
                }
                self.ports.trace(&message.session_key, &format!("Mail {named}: {cut} e non risulta partita (non e' nella posta inviata): la rimando."));
                self.send_confirmed(&message, &account, Some(key)).await?;
            }
            verdict @ (ReconcileResult::Ambiguous { .. } | ReconcileResult::Unproven { .. }) => {
                let (settled, why) = match &verdict {
                    ReconcileResult::Ambiguous { ids, why } => (
                        format!("ambiguous ({why}): {}", ids.join(", ")),
                        if *why == "other-row" {
                            "dopo la domanda e' partita da Topics un'altra mail con lo stesso oggetto agli stessi destinatari, quindi non so dire se questa sia partita".to_string()
                        } else {
                            "dopo la domanda e' partita una mail con lo stesso oggetto agli stessi destinatari ma con un testo diverso".to_string()
                        },
                    ),
                    ReconcileResult::Unproven { reason } => (
                        reason.clone(),
                        if account.is_exchange() {
                            "non la trovo negli elementi inviati, ma questa casella ci mette la copia solo dopo averla spedita, quindi puo' essere partita lo stesso".to_string()
                        } else {
                            format!("non posso provare che non sia partita ({reason})")
                        },
                    ),
                    _ => return Ok(()),
                };
                if !self.ledger.registry.settle(key, &settled)? {
                    return Ok(());
                }
                self.ports.discard_staging(&message.frozen.dir);
                return self.tell_once(key, &message, "settled", &format!("Mail {named}: {cut} e {why}. Non la rimando da solo: se non e' arrivata, chiedila di nuovo."));
            }
            ReconcileResult::Failed { reason } => {
                if let Some(&ms) = self.options.reconcile_retry_ms.get(attempt) {
                    self.schedule_reconcile(key.to_string(), attempt + 1, ms, None);
                    return Ok(());
                }
                return self.tell_once(key, &message, "exhausted", &format!("Invio forse partito ({named}): {cut} e non sono riuscito a controllare la posta inviata ({reason}). Resta in sospeso: riprovo al prossimo avvio, non la rimando senza controllo."));
            }
        }
        Ok(())
    }

    /// A yes on a question nobody is polling any more is still a yes to THAT message.
    fn answer_pending(&self, key: Option<&str>, said: &str) -> Result<bool, String> {
        let Some(key) = key else { return Ok(false) };
        let Some(message) = self.ledger.payload_of(key)? else { return Ok(false) };
        let quoted = short_subject(&message.subject);
        let refused = |reason: &str, line_reason: String| -> Result<bool, String> {
            if self.ledger.registry.drop_pending(key, reason)? {
                self.ports.discard_staging(&message.frozen.dir);
                self.ports.trace(&message.session_key, &format!("Invio NON partito ({} a {}, oggetto \"{quoted}\"): {line_reason}", message.account, message.to));
            }
            Ok(true)
        };
        let said = js::trim(said);
        if said.to_lowercase() != self.ports.confirm_label().to_lowercase() {
            return refused(&format!("the person answered \"{said}\""), format!("la risposta e' stata \"{said}\""));
        }
        let account = match self.ports.pick_account(Some(&message.account)) {
            Ok(account) => account,
            Err(error) => return refused(&error.message, error.message.clone()),
        };
        if !self.ledger.registry.start(key)? {
            return Ok(true);
        }
        self.ports.schedule(MailTask::Send { payload: Box::new(message.clone()), account, key: key.to_string() }, 0, None);
        Ok(true)
    }

    /// A board quick reply that names a question with no live rendez-vous. True
    /// when it was about a mail still waiting.
    pub fn answer_pending_mail_from_thread(&self, ask_id: Option<&str>, text: &str) -> bool {
        let Some(ask_id) = ask_id.filter(|a| !a.is_empty()) else { return false };
        let done = with_db(&*self.ledger.db, |db| ledger::pending_by_ask(db, ask_id))
            .map_err(|e| e.to_string())
            .and_then(|found| found.map_err(|e| e.to_string()))
            .and_then(|key| self.answer_pending(key.as_deref(), text));
        done.unwrap_or_else(|error| {
            eprintln!("[outbound] answer to a pending mail failed: {error}");
            false
        })
    }

    /// The same for the chat panel: the click names the row and the question.
    pub fn answer_mail_from_chat(&self, session_key: &str, tool_call_id: &str, questions: &[String], text: &str) -> MailChatVerdict {
        let verdict = || -> Result<MailChatVerdict, String> {
            let rows = with_db(&*self.ledger.db, |db| ledger::rows_by_tool_call(db, session_key, tool_call_id)).map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
            // An answer with no text is no click on a mail.
            if text.is_empty() {
                return Ok(if rows.is_empty() { MailChatVerdict::None } else { MailChatVerdict::Empty });
            }
            Ok(match pick_chat_mail_row(&rows, questions) {
                Picked::None => MailChatVerdict::None,
                Picked::Mismatch => MailChatVerdict::Mismatch,
                Picked::Row(row) if row.state != "pending" => MailChatVerdict::Settled,
                Picked::Row(row) => {
                    if self.answer_pending(Some(&row.key), text)? {
                        MailChatVerdict::Answered
                    } else {
                        MailChatVerdict::None
                    }
                }
            })
        };
        verdict().unwrap_or_else(|error| {
            eprintln!("[outbound] chat answer to a pending mail failed: {error}");
            MailChatVerdict::None
        })
    }
}
