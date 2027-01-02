//! The scheduled review behind `server-landing::ports::flow::FlowScheduled`: the
//! pass of `server-metering::review` over the doors the flow opens, and the machine
//! it runs on (`services/scheduled-review*.ts`).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use topics_server_chat::external::request_audit::{card_origin_lost, card_request_sources};
use topics_server_core::js;
use topics_server_landing::ports::flow::{FlowCards, FlowHost, FlowNote, FlowScheduled, OutcomeRecord, OutsideMain, ScheduledCard, ScheduledDoors, ScheduledOnMain, SenseAsk};
use topics_server_landing::records::card_work_dirs;
use topics_server_metering::review::api as review;
use topics_server_metering::review::ports::{BranchRest, OnMain, PrCi, ReviewDoors};
use topics_server_native_agent::session::host_binary::{turn_host_binary, Lookup};
use topics_server_tasks::reconciler::ReviewCi;

use super::{Host, COMMAND_TIMEOUT};
use crate::wire::review::reviewer_tools::{thread_of, Machine, Policy};
use crate::wire::review_ci::{expired_note, read_review_ci, Asked, NOTE_PREFIX, UNREAD_NOTE};
use crate::wire::tasks::date_ms;

/// A shape of one module as the shape of another: same field names in JSON.
macro_rules! reshape {
    ($value:expr) => {
        serde_json::to_value($value).and_then(serde_json::from_value).map_err(|e| e.to_string())
    };
}

impl Host {
    fn machine(&self) -> Result<Machine, String> {
        Ok(Machine::of(&*self.app()?, self.runtime.clone()))
    }

    /// The body of the branch's pull request. `None`: it could not be read (no PR, no `gh`, no answer).
    fn pr_body(&self, repo: &str, branch: &str) -> Option<String> {
        use topics_server_landing::ports::{Command, Runner};
        if branch.is_empty() {
            return None;
        }
        let out = self.desk().ok()?.runner().run(&Command { argv: &["gh", "pr", "view", branch, "--json", "body"], cwd: Some(repo), timeout: COMMAND_TIMEOUT, ..Command::default() });
        let read: Value = serde_json::from_str(&out.stdout).ok().filter(|_| out.code == 0)?;
        read["body"].as_str().map(String::from)
    }

    /// The CI of the delivery's pull request, and what the card says of it.
    fn review_ci(&self, card: &review::ScheduledReviewCard) -> Result<ReviewCi, String> {
        let (Some(branch), Some(commit)) = (card.delivery_branch.as_deref(), card.delivery_commit.as_deref()) else { return Ok(ReviewCi::Unread) };
        let repo = self.integration_repo(&card.id).ok_or("the card's repository was not found")?;
        let desk = self.desk()?;
        let run = |argv: &[&str], cwd: &str| {
            use topics_server_landing::ports::{Command, Runner};
            let out = desk.runner().run(&Command { argv, cwd: Some(cwd), timeout: COMMAND_TIMEOUT, ..Command::default() });
            (out.code, out.stdout)
        };
        let since = card.review_at.as_deref().and_then(date_ms).map(|ms| ms as i64);
        let ci = read_review_ci(&Asked { repo: &repo, branch, commit, since, now: js::now_ms() }, &run);
        let note = match &ci {
            ReviewCi::Expired { why } => expired_note(why),
            ReviewCi::Unread => UNREAD_NOTE.to_string(),
            _ => return Ok(ci),
        };
        self.add_comment(&FlowNote { task_id: &card.id, author: "system", kind: Some("service"), content: &note, replaces: Some(NOTE_PREFIX), once: true })?;
        Ok(ci)
    }
}

/// The doors of the flow as the pass asks them.
struct Pass<'a> {
    host: &'a Host,
    doors: &'a dyn ScheduledDoors,
}

type Card = review::ScheduledReviewCard;

impl ReviewDoors for Pass<'_> {
    fn files(&mut self, _: &Card) -> Result<Option<Vec<String>>, String> {
        self.doors.files()
    }
    /// Rules that cannot be read name no place: [`Policy`] then leaves every file to a person.
    fn person_paths(&mut self, _: &str) -> Vec<Value> {
        let read = self.doors.person_paths().and_then(|paths| paths.iter().map(serde_json::to_value).collect::<Result<_, _>>().map_err(|e| e.to_string()));
        read.unwrap_or_else(|_| vec![Value::Null])
    }
    fn inspect(&mut self, _: &Card, files: &[String], unit_ran_in_ci: bool) -> Result<review::InspectionReport, String> {
        reshape!(self.doors.inspect(files, unit_ran_in_ci)?)
    }
    fn work_branch(&mut self, card: &Card) -> String {
        let repo = self.host.integration_repo(&card.id);
        repo.map_or_else(|| "main".to_owned(), |repo| topics_server_core::work_branch::of(Path::new(&repo)))
    }
    fn false_main_claims(&mut self, _: &Card) -> Result<Option<Vec<String>>, String> {
        self.doors.false_main_claims()
    }
    fn on_main(&mut self, _: &Card) -> Result<Option<OnMain>, String> {
        Ok(self.doors.on_main()?.map(|said| match said {
            ScheduledOnMain::No => OnMain::No,
            ScheduledOnMain::Yes => OnMain::Yes,
            ScheduledOnMain::Undone => OnMain::Undone,
            ScheduledOnMain::Unclear => OnMain::Unclear,
        }))
    }
    fn outside_main(&mut self, _: &Card) -> Result<BranchRest, String> {
        Ok(match self.doors.outside_main() {
            OutsideMain::Nothing => BranchRest::Nothing,
            OutsideMain::Commit(sha) => BranchRest::Commit(sha),
            OutsideMain::Unknown => BranchRest::Unknown,
        })
    }
    fn bounced_before(&mut self, _: &Card) -> Option<String> {
        self.doors.bounced_before()
    }
    fn sense(&mut self, _: &Card, files: &[String], options: Option<&review::SenseOptions>) -> Result<review::SenseVerdict, String> {
        let options = options.map(serde_json::to_value).transpose().map_err(|e| e.to_string())?;
        reshape!(self.doors.sense(files, options.as_ref())?)
    }
    fn covers(&mut self, _: &str) -> Vec<String> {
        self.doors.covers()
    }
    fn diff_chunks(&mut self, _: &Card) -> Result<Option<u32>, String> {
        Ok(self.doors.diff_chunks()?.map(|n| u32::try_from(n).unwrap_or(u32::MAX)))
    }
    fn reads_threads(&self) -> bool {
        true
    }
    fn thread(&mut self, _: &Card) -> Result<Option<Vec<review::ThreadLine>>, String> {
        reshape!(self.doors.thread())
    }
    fn record(&mut self, entry: review::OutcomeRecord) -> Result<(), String> {
        let outcome = entry.outcome.as_str().to_string();
        self.doors.record(&OutcomeRecord { task_id: entry.task_id, commit: entry.commit, outcome, reason: entry.reason, at: entry.at });
        Ok(())
    }
    fn turn_is_live(&mut self, _: &Card) -> bool {
        self.doors.turn_is_live()
    }
    fn pr_ci(&mut self, card: &Card) -> Option<PrCi> {
        match self.host.review_ci(card) {
            Ok(ReviewCi::Red { name }) => Some(PrCi::Red(name)),
            Ok(ReviewCi::Waiting { why } | ReviewCi::Expired { why }) => Some(PrCi::Held(why)),
            Ok(ReviewCi::Go { unit_ran: true, .. }) => Some(PrCi::UnitRan),
            Ok(ReviewCi::Go { .. } | ReviewCi::Unread) => None,
            // Nothing is spent on a card whose CI could not even be asked.
            Err(why) => Some(PrCi::Held(why)),
        }
    }
    fn decided_since(&mut self, _: &Card) -> bool {
        self.doors.decided_since()
    }
    fn bounce(&mut self, _: &Card, why: &str) -> bool {
        self.doors.bounce(why)
    }
    fn answer(&mut self, _: &Card, text: &str) -> bool {
        self.doors.answer(text)
    }
    fn rounds_spent(&mut self, _: &Card) -> bool {
        self.doors.rounds_spent()
    }
    fn left_at_cap(&mut self, _: &Card) -> bool {
        self.doors.left_at_cap()
    }
    fn say_capped(&mut self, _: &Card, why: &str) {
        self.doors.say_capped(why);
    }
    fn clear(&mut self, _: &Card, note: &str) {
        self.doors.clear(note);
    }
    fn land(&mut self, card: &Card) -> bool {
        self.doors.land().unwrap_or_else(|error| {
            self.doors.log(&format!("[scheduled-review] {}: land not asked: {error}", card.id.get(..8).unwrap_or(&card.id)));
            false
        })
    }
    fn close(&mut self, _: &Card, proof: &str) -> bool {
        self.doors.close(proof)
    }
    fn close_with_proof(&mut self, _: &Card, proof: &str) -> bool {
        self.doors.close_with_proof(proof)
    }
    fn stamp(&mut self, _: &Card, at: &str) {
        self.doors.stamp(at);
    }
    fn log(&mut self, line: &str) {
        self.doors.log(line);
    }
}

impl FlowScheduled for Host {
    /// A card this side cannot read is not due.
    fn due(&self, card: &ScheduledCard, now_ms: i64, minutes: i64, immediate: bool, no_delivery: bool) -> bool {
        let card: Result<Card, String> = reshape!(card);
        card.is_ok_and(|card| review::scheduled_review_due(&card, now_ms as f64, minutes as f64, review::DueOptions { immediate, no_delivery }))
    }
    fn review(&self, card: &ScheduledCard, doors: &dyn ScheduledDoors) -> Result<String, String> {
        let card: Card = reshape!(card)?;
        Ok(review::review_scheduled(&card, &mut Pass { host: self, doors }, &Policy, js::now_ms()).as_str().to_string())
    }
    fn in_ci_phase(&self, card: &Value) -> bool {
        card["landIntent"].as_str().is_some_and(|who| !who.is_empty()) || card["stage"] == "ci"
    }
    fn inspect(&self, repo: &str, task_id: &str, commit: &str, files: &[String], unit_ran_in_ci: bool) -> Result<Value, String> {
        let named = std::env::var_os("TOPICS_TURN_HOST_BIN").filter(|bin| !bin.is_empty()).map(PathBuf::from);
        // The variable, the checkout's own build, then the one this server starts turns with.
        let mine = turn_host_binary(&BTreeMap::new(), &Lookup::here(self.app()?.root.clone()));
        let turn_hosts = named.into_iter().chain([Path::new(repo).join(review::turn_host_path()), PathBuf::from(mine)]).collect();
        let options = review::InspectOptions { unit_ran_in_ci, turn_hosts };
        let report = review::inspect_delivery(Path::new(repo), task_id, commit, files, &options, &self.machine()?)?;
        serde_json::to_value(report).map_err(|e| e.to_string())
    }
    fn false_main_claims(&self, repo: &str, thread: &[Value]) -> Result<Option<Vec<String>>, String> {
        let words = review::delivery_claim_words(&thread_of(thread), &Policy);
        Ok(review::false_main_claims(Path::new(repo), &words, &self.machine()?))
    }
    fn earlier_send_back(&self, thread: &[Value], marker: &str, repo: &str, branch: &str) -> Option<String> {
        review::earlier_send_back(&thread_of(thread), marker, || self.pr_body(repo, branch), &Policy)
    }
    fn on_main(&self, repo: &str, commit: &str) -> Result<Option<bool>, String> {
        Ok(review::is_on_main(Path::new(repo), commit, &self.machine()?))
    }
    fn delivery_diff(&self, repo: &str, commit: &str) -> Option<String> {
        review::delivery_diff(Path::new(repo), commit, &self.machine().ok()?)
    }
    fn split_diff(&self, diff: &str) -> Option<Vec<String>> {
        review::split_diff(diff, None)
    }
    fn diff_is_clipped(&self, diff: &str) -> bool {
        review::diff_is_clipped(diff)
    }
    fn run_sense(&self, ask: &SenseAsk<'_>) -> Result<Value, String> {
        let nonce = review::new_sense_nonce().ok_or("the system gave no randomness for a nonce")?;
        let options: Option<review::SenseOptions> = ask.options.map(|o| reshape!(o)).transpose()?;
        let task = ask.task_id.to_string();
        let (origin, origin_lost) = self.app()?.ctx.db.read_blocking(move |db| Ok((card_request_sources(db, &task)?, card_origin_lost(db, &task)?))).map_err(|e| e.to_string())?;
        let from_message = origin.is_some();
        let pr_body = self.pr_body(ask.repo, ask.branch);
        let mark = review::pr_mark(pr_body.as_deref());
        let input = review::SenseInput {
            pr_body,
            origin,
            title: ask.title.into(),
            description: ask.description.into(),
            thread: ask.thread.into(),
            human_ask: ask.human_ask.into(),
            diff: ask.diff.into(),
            nonce: nonce.clone(),
            options,
            work_dirs: card_work_dirs(ask.description, &self.app()?.ctx.home),
        };
        let models = review::SenseModels { primary: ask.reviewer_models.primary.clone(), fallback: ask.reviewer_models.fallback.clone() };
        let model = review::sense_model_for(ask.card_model, &models, &Policy);
        let prompt = review::build_sense_prompt(&input, &Policy);
        let answered = review::run_sense(&prompt, &model, Path::new(ask.cwd), &nonce, &self.machine()?);
        let mut verdict = json!(review::read_card_verdict(answered, from_message, origin_lost));
        if verdict["kind"] == "reject" {
            verdict["mark"] = json!(mark);
        }
        Ok(verdict)
    }
    fn thread_lines(&self, thread: &[Value]) -> Value {
        json!(review::thread_lines_of(&thread_of(thread), &Policy))
    }
    fn thread_as_text(&self, thread: &[Value]) -> String {
        thread.iter().filter_map(|c| c["content"].as_str()).collect::<Vec<_>>().join("\n\n")
    }
}
