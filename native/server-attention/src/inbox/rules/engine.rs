//! `server/mail/rules/engine.ts`: looks at what the receiving round stored and
//! does the actions of the rules, once. Nothing here sends a mail.

use std::collections::BTreeSet;
use std::sync::Arc;

use topics_server_core::Db;

use super::chat_text::{chat_mail_text, ChatMailFacts, Reason};
use super::classify::classify;
use super::prefilter::skips_model;
use super::store::{self, MailRule, OwedMessage, RuleActionRow, REPLY_RULE_ID};
use crate::inbox::contract::command_draft;
use crate::inbox::js::{clip, str_of};
use crate::inbox::mailboxes::Mailbox;
use crate::ports::inbox::{Commands, RuleEffects, SentMail, WaitWords};

pub const BEAT_MS: u64 = 5_000;

/// The fixed text of a card born from a mail: never the subject, never the body.
pub fn card_text(mailbox: &str, sender: &str, provider_id: &str) -> (String, String) {
    let mut flat = String::new();
    let mut space = false;
    for c in sender.chars() {
        if (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}' {
            space = true;
            continue;
        }
        if space {
            flat.push(' ');
            space = false;
        }
        flat.push(c);
    }
    if space {
        flat.push(' ');
    }
    let sender = clip(&flat, 120);
    (
        format!("Mail on {mailbox} from {sender} ({})", clip(provider_id, 80)),
        format!(
            "A mail arrived on mailbox \"{mailbox}\" from {sender}.\nMessage id: {}.\nThe card carries no subject and no body. Read the message with read_mail; this card does not start by itself.",
            clip(provider_id, 200)
        ),
    )
}

pub trait RulesWorld: Send + Sync {
    fn mailboxes(&self) -> Vec<Mailbox>;
    fn now_ms(&self) -> i64 {
        topics_server_core::js::now_ms()
    }
}

pub struct RulesPorts {
    pub world: Arc<dyn RulesWorld>,
    pub commands: Arc<dyn Commands>,
    pub words: Arc<dyn WaitWords>,
    pub sent: Arc<dyn SentMail>,
    pub effects: Arc<dyn RuleEffects>,
}

#[derive(Debug, Default, Clone, PartialEq)]
pub struct Swept {
    pub looked: usize,
    pub planned: usize,
    pub done: usize,
    pub failed: usize,
}

enum Verdict {
    Done,
    Retry,
    Failed(String),
}

#[derive(Clone)]
pub struct MailRules {
    db: Db,
    ports: Arc<RulesPorts>,
}

impl MailRules {
    pub fn new(db: Db, ports: RulesPorts) -> Self {
        Self { db, ports: Arc::new(ports) }
    }

    fn condition_fits(&self, rule: &MailRule, mailbox: &Mailbox, message: &OwedMessage, class: Option<&str>) -> bool {
        let words = &self.ports.words;
        if let Some(from) = rule.when("from") {
            if !words.sender_fits(from, &message.from) || !words.sender_verified(message.auth_results.as_deref(), &mailbox.trusted_authserv, &message.from) {
                return false;
            }
        }
        if rule.when("subjectContains").is_some_and(|s| !message.subject.to_lowercase().contains(&s.to_lowercase())) {
            return false;
        }
        !rule.when("messageClass").is_some_and(|c| class != Some(c))
    }

    /// A reply to a mail an agent sent goes into the chat that sent it.
    async fn route_reply(&self, message: &OwedMessage) -> Result<usize, String> {
        let Some(in_reply_to) = message.in_reply_to.clone().filter(|r| !r.is_empty()) else { return Ok(0) };
        let (message, sent, now_ms) = (message.clone(), self.ports.sent.clone(), self.ports.world.now_ms());
        self.db
            .write(move |c| {
                let ids = store::sent_ids_for(c, &message.mailbox, &in_reply_to)?;
                let Some(session) = sent.origin_of_sent(c, &ids) else { return Ok(0) };
                Ok(usize::from(store::plan_row(c, REPLY_RULE_ID, "Reply to a sent mail", &message, 0, "chat", Some(&session), now_ms)?))
            })
            .await
            .map_err(|e| e.to_string())
    }

    async fn look_at(&self, message: &OwedMessage) -> Result<usize, String> {
        let boxes = self.ports.world.mailboxes();
        // A mailbox that is gone, or a message of ours: not owed any more.
        let Some(mailbox) = boxes.into_iter().find(|b| b.name == message.mailbox).filter(|_| !message.own) else { return Ok(0) };
        let mut planned = self.route_reply(message).await?;
        if !mailbox.rules_enabled {
            return Ok(planned);
        }
        let name = mailbox.name.clone();
        let rules = self.db.read(move |c| Ok(store::list_rules(c, Some(&name)))).await.map_err(|e| e.to_string())?.map_err(|e| e.0)?;
        let rules: Vec<MailRule> = rules.into_iter().filter(|r| r.enabled).collect();
        let mut class: Option<Option<String>> = None;
        for rule in &rules {
            if rule.when("messageClass").is_some() && class.is_none() {
                let mut seen = BTreeSet::new();
                let classes: Vec<String> = rules.iter().filter_map(|r| r.when("messageClass")).filter(|c| seen.insert(*c)).map(str::to_string).collect();
                let mut found = if skips_model(&message.from, &message.subject) { None } else { classify(&*self.ports.commands, &mailbox, message, &classes).await? };
                // A reply to a mail the owner wrote is never suspicious.
                if found.as_deref() == Some("suspicious") {
                    let (mail, reply) = (message.mailbox.clone(), message.in_reply_to.clone());
                    if self.db.read(move |c| store::answers_own_mail(c, &mail, reply.as_deref())).await.map_err(|e| e.to_string())? {
                        found = Some("important".into());
                    }
                }
                class = Some(found);
            }
            if !self.condition_fits(rule, &mailbox, message, class.as_ref().and_then(|c| c.as_deref())) {
                continue;
            }
            let (planning, message, now_ms) = (rule.clone(), message.clone(), self.ports.world.now_ms());
            planned += self
                .db
                .write(move |c| {
                    let mut planned = 0;
                    for index in 0..planning.action_count() {
                        planned += usize::from(store::plan_action(c, &planning, &message, index, now_ms)?);
                    }
                    Ok(planned)
                })
                .await
                .map_err(|e| e.to_string())?;
            if rule.stop {
                break;
            }
        }
        Ok(planned)
    }

    /// The brief the owner wrote in the rule that planned this action.
    async fn brief_of(&self, row: &RuleActionRow) -> Result<Option<String>, String> {
        let (mailbox, rule_id, index) = (row.mailbox.clone(), row.rule_id.clone(), row.action_index);
        let rules = self.db.read(move |c| Ok(store::list_rules(c, Some(&mailbox)))).await.map_err(|e| e.to_string())?.map_err(|e| e.0)?;
        let action = rules.iter().find(|r| r.id == rule_id).and_then(|r| usize::try_from(index).ok().and_then(|i| r.action(i)));
        Ok(action.filter(|a| str_of(a.get("kind")) == "chat").and_then(|a| a.get("brief")).and_then(|b| b.as_str()).map(str::to_string))
    }

    async fn perform(&self, row: &RuleActionRow) -> Result<Verdict, String> {
        let mailbox = self.ports.world.mailboxes().into_iter().find(|b| b.name == row.mailbox);
        let effects = &self.ports.effects;
        match row.kind.as_str() {
            "alert" => {
                let verdict = effects
                    .alert(
                        &format!("mail:{}", row.mailbox),
                        &format!("mail-rule:{}", row.id),
                        &format!("Mail on {}: {}", row.mailbox, row.rule_name),
                        &format!("A message from {} matched the rule \"{}\".", clip(&row.sender, 120), row.rule_name),
                    )
                    .await;
                Ok(if verdict == "quiet" { Verdict::Retry } else { Verdict::Done })
            }
            "card" => {
                let (title, description) = card_text(&row.mailbox, &row.sender, &row.provider_id);
                let project = row.param.clone().unwrap_or_default();
                let input = serde_json::json!({
                    "projectId": project, "text": title, "description": description, "status": "backlog",
                    "idempotencyKey": format!("mail-rule-action:{}", row.id), "createdSource": "mail rule",
                });
                let id = effects.create_card(input).await?;
                effects.card_created(&id, &project);
                Ok(Verdict::Done)
            }
            "chat" => {
                let message_row = row.message_row_id;
                let facts = self.db.read(move |c| store::message_facts(c, message_row)).await.map_err(|e| e.to_string())?;
                let Some(facts) = facts else { return Ok(Verdict::Failed("the message is not stored any more".into())) };
                let reason = if row.rule_id == REPLY_RULE_ID { Reason::ReplyTo(facts.in_reply_to.as_deref().unwrap_or("")) } else { Reason::Rule(&row.rule_name) };
                let verified = mailbox.as_ref().is_some_and(|b| self.ports.words.sender_verified(facts.auth_results.as_deref(), &b.trusted_authserv, &facts.from));
                let brief = self.brief_of(row).await?;
                let text = chat_mail_text(
                    &*self.ports.words,
                    &ChatMailFacts { reason, mailbox: &facts.mailbox, from: &facts.from, subject: &facts.subject, received_at: &facts.received_at, message_id: &facts.provider_id, snippet: &facts.snippet, verified, brief: brief.as_deref() },
                );
                let verdict = effects.wake_chat(&format!("mail-rule-action:{}", row.id), row.param.as_deref().unwrap_or(""), &text).await?;
                Ok(match verdict.as_deref() {
                    Some("done") => Verdict::Done,
                    Some("gone") => Verdict::Failed("the chat is closed or gone".into()),
                    _ => Verdict::Retry,
                })
            }
            _ => {
                let Some(mailbox) = mailbox.filter(|b| b.adapter.as_ref().is_some_and(|a| a.can_draft)) else {
                    return Ok(Verdict::Failed("the adapter cannot prepare drafts".into()));
                };
                command_draft(&*self.ports.commands, &mailbox, &format!("mail-rule-action:{}", row.id), &row.provider_id).await.map_err(|e| e.0)?;
                Ok(Verdict::Done)
            }
        }
    }

    /// One round. What fails stays for the next one, or is closed as failed with
    /// its reason; the error is only for a database that cannot be reached.
    pub async fn sweep(&self) -> Result<Swept, String> {
        let said = |e: topics_server_core::DbError| e.to_string();
        let mut out = Swept::default();
        for message in self.db.read(|c| store::owed_messages(c, 50)).await.map_err(said)? {
            match self.look_at(&message).await {
                Ok(planned) => out.planned += planned,
                Err(error) => {
                    eprintln!("[mail-rules] look failed: {error}");
                    continue;
                }
            }
            let row_id = message.row_id;
            self.db.write(move |c| store::clear_owed(c, row_id)).await.map_err(said)?;
            out.looked += 1;
        }
        for row in self.db.read(|c| store::pending_actions(c, 100)).await.map_err(said)? {
            let verdict = self.perform(&row).await.unwrap_or_else(Verdict::Failed);
            let (status, detail) = match verdict {
                Verdict::Retry => continue,
                Verdict::Done => ("done", None),
                Verdict::Failed(why) => ("failed", Some(why)),
            };
            let (id, now_ms) = (row.id, self.ports.world.now_ms());
            if self.db.write(move |c| store::close_action(c, id, status, detail.as_deref(), now_ms)).await.map_err(said)? {
                if status == "done" {
                    out.done += 1;
                } else {
                    out.failed += 1;
                }
            }
        }
        Ok(out)
    }
}
