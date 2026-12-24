//! `server/mail/inbox/wiring.ts` and `server/mail/rules/wiring.ts`: the round
//! and the rules built on the server's own parts.

use std::sync::Arc;

use topics_server_core::Db;

use super::abort::Abort;
use super::contract::{command_watch, AdapterError, CommandList, ListAdapter};
use super::inbox::{Inbox, InboxAlert, InboxWorld};
use super::mailboxes::{merge_mailboxes, parse_mailboxes, Mailbox};
use super::rules::engine::{MailRules, RulesWorld, BEAT_MS};
use crate::ports::inbox::{Boot, BoxFuture, Commands, InboxHooks, MailSettings, RuleEffects};

/// The list as it is now: the setting wins over the environment entry of the same name.
pub fn current_mailboxes(settings: &dyn MailSettings) -> Vec<Mailbox> {
    merge_mailboxes(parse_mailboxes(settings.mailboxes_setting().as_deref()), &settings.env_accounts())
}

pub struct ServerMail {
    pub settings: Arc<dyn MailSettings>,
    pub commands: Arc<dyn Commands>,
    /// The owner's alert.
    pub effects: Arc<dyn RuleEffects>,
    pub hooks: Option<Arc<dyn InboxHooks>>,
}

impl InboxWorld for ServerMail {
    fn mailboxes(&self) -> Vec<Mailbox> {
        current_mailboxes(&*self.settings)
    }
    fn adapter_for(&self, mailbox: &Mailbox) -> Arc<dyn ListAdapter> {
        Arc::new(CommandList { commands: self.commands.clone(), mailbox: mailbox.clone() })
    }
    fn can_watch(&self) -> bool {
        true
    }
    fn watch(&self, mailbox: Mailbox, on_bell: Box<dyn FnMut() + Send>, abort: Abort) -> Option<BoxFuture<'static, Result<(), AdapterError>>> {
        let commands = self.commands.clone();
        Some(Box::pin(async move { command_watch(&*commands, &mailbox, on_bell, abort).await }))
    }
    fn alert(&self, alert: InboxAlert) {
        let effects = self.effects.clone();
        tokio::spawn(async move {
            effects.alert(&alert.subject, &alert.scope, &alert.title, &alert.body).await;
        });
    }
    fn hooks(&self) -> Option<Arc<dyn InboxHooks>> {
        self.hooks.clone()
    }
}

impl RulesWorld for ServerMail {
    fn mailboxes(&self) -> Vec<Mailbox> {
        current_mailboxes(&*self.settings)
    }
}

/// `startMailInbox`. With no mailbox declared nothing runs.
pub fn start_mail_inbox(db: Db, world: Arc<ServerMail>) -> Inbox {
    let inbox = Inbox::new(db, world, None);
    inbox.start();
    inbox
}

/// `startMailRules`: quiet mode builds the service but arms no round.
pub fn start_mail_rules(rules: MailRules, boot: &dyn Boot) -> MailRules {
    if !boot.quiet_skip("mail rules (classifier and owner alerts)") {
        let round = rules.clone();
        boot.beat(
            "mail-rules",
            BEAT_MS,
            Arc::new(move || {
                let rules = round.clone();
                Box::pin(async move {
                    if let Err(error) = rules.sweep().await {
                        eprintln!("[mail-rules] round failed: {error}");
                    }
                })
            }),
        );
    }
    rules
}
