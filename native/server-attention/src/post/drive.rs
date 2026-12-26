//! Parity driver of this area: the same inputs the TypeScript is given.

use std::sync::{Arc, Mutex};

use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use super::digest::{apply, items, render, reply, service, state, wiring};
use super::fakes::{lock, FakeMail, SqlRegister};
use super::ledger::{self, MailLedger, MailPayload};
use super::reconcile::{self, ReconcileInput, SearchRun};
use super::send::{self, MailSend, MailSendOptions};
use super::waits::{store, view, wake_text};
use crate::api::WaitOwnerKind;
use crate::ports::*;

fn read<T: DeserializeOwned>(value: &Value) -> Result<T, String> {
    serde_json::from_value(value.clone()).map_err(|e| format!("bad input: {e}"))
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}

fn out(value: impl serde::Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

fn block<T>(future: impl std::future::Future<Output = T>) -> Result<T, String> {
    Ok(tokio::runtime::Builder::new_current_thread().enable_time().build().map_err(|e| e.to_string())?.block_on(future))
}

struct Poster(Mutex<Vec<Value>>, Vec<Value>);

impl CommentPoster for Poster {
    fn post_card_comment<'a>(&'a self, project_id: String, task_id: String, body: Value) -> BoxFuture<'a, Result<apply::CardCommentResult, String>> {
        let mut posted = lock(&self.0);
        let answer = self.1.get(posted.len()).cloned().unwrap_or_else(|| json!({ "ok": true, "status": 201 }));
        posted.push(json!({ "projectId": project_id, "taskId": task_id, "body": body }));
        Box::pin(std::future::ready(match answer.get("throw") {
            Some(message) => Err(text(message).to_string()),
            None => read(&answer),
        }))
    }
}

/// Table steps of the waits on one database, each answering as the TypeScript.
fn waits(input: &Value) -> Result<Value, String> {
    let db = Connection::open(text(&input["db"])).map_err(|e| e.to_string())?;
    let boxes: Vec<store::WaitMailbox> = read(&input["boxes"])?;
    let mut results = Vec::new();
    for step in input["steps"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
        let now = step["now"].as_i64().unwrap_or(0);
        let id = text(&step["id"]);
        let sql = |e: topics_server_core::rusqlite::Error| e.to_string();
        let result: Result<Value, String> = (|| match text(&step["do"]) {
            "create" => out(store::create_wait(&db, &read(&step["input"])?, &boxes, now).map_err(|e| e.to_string())?),
            "match" => {
                let boxed = boxes.iter().find(|b| b.name == text(&step["box"])).ok_or("no box")?;
                let fresh: Vec<store::WaitMessage> = read(&step["fresh"])?;
                out(store::match_waits(&db, boxed, &fresh, now).map_err(sql)?.len())
            }
            "expire" => out(store::expire_due(&db, now).map_err(sql)?),
            "cancel" => out(store::cancel_wait(&db, id, now, step["note"].as_str().unwrap_or("cancelled"), step["release"].as_bool().unwrap_or(false)).map_err(sql)?),
            "mark" => out(store::mark_wake(&db, id, text(&step["state"])).map_err(sql)?),
            "get" => out(store::get_wait(&db, id).map_err(sql)?),
            "open" => out(store::list_open_waits(&db).map_err(sql)?),
            "pending" => out(store::pending_wakes(&db).map_err(sql)?),
            "visible" => {
                let owner = step["owner"]["kind"].as_str().and_then(WaitOwnerKind::parse).map(|k| (k, text(&step["owner"]["id"])));
                out(store::list_visible_waits(&db, now, owner).map_err(sql)?)
            }
            "view" => {
                let facts: std::collections::HashMap<String, view::MailboxFacts> = read(&step["facts"])?;
                let list = store::list_visible_waits(&db, now, None).map_err(sql)?;
                out(view::describe_waits(list, |name| facts.get(name).cloned().unwrap_or_default()))
            }
            "count" => out(store::count_open(&db, text(&step["mailbox"])).map_err(sql)?),
            "expiry" => out(store::next_expiry(&db, text(&step["mailbox"])).map_err(sql)?),
            "hold" => out(!super::waits::wake::mail_wait_hold_sql(&db).map_err(sql)?.is_empty()),
            other => Err(format!("unknown step {other}")),
        })();
        results.push(match result {
            Ok(value) => json!({ "ok": value }),
            Err(message) => json!({ "err": message }),
        });
    }
    Ok(Value::Array(results))
}

/// Steps of the mail send on one database, with the CLI as a local script.
fn mail(input: &Value) -> Result<Value, String> {
    let db = Arc::new(Mutex::new(Connection::open(text(&input["db"])).map_err(|e| e.to_string())?));
    let now = text(&input["now"]).to_string();
    let ports = FakeMail {
        accounts: read(&input["accounts"])?,
        env: read(&input["env"])?,
        search_dirs: read(&input["searchDirs"])?,
        frozen_error: input["frozenError"].as_str().map(str::to_string),
        ..FakeMail::default()
    };
    let log = ports.log.clone();
    let ledger = MailLedger { db: db.clone(), registry: Arc::new(SqlRegister { db: db.clone(), now }) };
    let mut options = MailSendOptions::new(input["cliTimeoutMs"].as_u64().unwrap_or(5000));
    options.reconcile_delay_ms = Some(input["delayMs"].as_u64().unwrap_or(1));
    options.reconcile_retry_ms = read(&input["retryMs"])?;
    let send = MailSend::new(ports, ledger, options);
    let mut results = Vec::new();
    let mut next_task = 0;
    for step in input["steps"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
        let key = step["key"].as_str();
        let answered = |a: send::SendAnswer| json!({ "status": a.status, "body": a.body });
        let result = match text(&step["do"]) {
            "start" => send.ledger.registry.start(key.unwrap_or("")).map(|v| json!(v)),
            "send" => {
                let message: MailPayload = read(&step["message"])?;
                let account: MailAccount = read(&step["account"])?;
                block(send.send_confirmed(&message, &account, key))?.map(answered)
            }
            "known" => send.answer_known(key.unwrap_or(""), step["hold"].as_str()).map(answered),
            "thread" => Ok(json!(send.answer_pending_mail_from_thread(step["askId"].as_str(), text(&step["text"])))),
            "chat" => {
                let questions: Vec<String> = read(&step["questions"])?;
                Ok(json!(send.answer_mail_from_chat(text(&step["sessionKey"]), text(&step["toolCallId"]), &questions, text(&step["text"])).as_str()))
            }
            // Every task scheduled so far, in order, those they schedule included.
            "drain" => {
                let mut ran = 0;
                while ran < 20 {
                    let task = lock(&log).scheduled.get(next_task).cloned();
                    let Some((task, _)) = task else { break };
                    next_task += 1;
                    ran += 1;
                    block(send.run_task(task))?;
                }
                Ok(json!(ran))
            }
            other => Err(format!("unknown step {other}")),
        };
        results.push(match result {
            Ok(value) => json!({ "ok": value }),
            Err(message) => json!({ "err": message }),
        });
    }
    let log = lock(&log);
    Ok(json!({ "results": results, "traced": log.traced }))
}

fn reconciled(input: &Value) -> Result<Value, String> {
    let account: MailAccount = read(&input["account"])?;
    let payload: MailPayload = read(&input["payload"])?;
    let others: Vec<reconcile::OtherSentMail> = read(&input["others"])?;
    let answers: Mutex<Vec<SearchRun>> = Mutex::new(read(&input["answers"])?);
    let argvs: Mutex<Vec<Vec<String>>> = Mutex::default();
    let run = |argv: Vec<String>| -> BoxFuture<'_, SearchRun> {
        lock(&argvs).push(argv);
        let mut queue = lock(&answers);
        let next = if queue.is_empty() { SearchRun { exit_code: Some(1), stderr: "no answer".into(), ..SearchRun::default() } } else { queue.remove(0) };
        Box::pin(std::future::ready(next))
    };
    let result = block(reconcile::reconcile_mail(ReconcileInput {
        account: &account,
        payload: &payload,
        created_at_ms: input["createdAtMs"].as_i64().unwrap_or(0),
        others: &others,
        run: &run,
    }))?;
    let argvs = lock(&argvs).clone();
    Ok(json!({ "result": result, "argvs": argvs }))
}

fn digest_items(input: &Value) -> Result<Vec<items::DigestItem>, String> {
    let rows: Vec<items::DigestRow> = read(&input["rows"])?;
    let jobs: Vec<items::JobSummary> = read(&input["jobs"])?;
    let cards: std::collections::HashMap<String, items::CardDetail> = read(&input["cards"])?;
    Ok(items::collect_digest_items(&rows, |id| cards.get(id).cloned(), &jobs))
}

pub fn drive(op: &str, input: &Value) -> Result<Value, String> {
    match op {
        "waits" => waits(input),
        "mail" => mail(input),
        "reconcile" => reconciled(input),
        "wakeText" => {
            let f = |k: &str| text(&input[k]).to_string();
            let (kind, wait_id, mailbox, from) = (f("kind"), f("waitId"), f("mailbox"), f("from"));
            let (subject, received_at, message_id) = (f("subject"), f("receivedAt"), f("messageId"));
            out(wake_text::wake_text(&wake_text::WakeFacts { kind: &kind, wait_id: &wait_id, mailbox: &mailbox, from: &from, subject: &subject, received_at: &received_at, message_id: &message_id }))
        }
        "senderFits" => out(store::sender_fits(text(&input["criterion"]), text(&input["from"]))),
        "senderVerified" => out(store::sender_verified(input["authResults"].as_str(), text(&input["trusted"]), text(&input["from"]))),
        "addressOf" => out(crate::inbox::address::sender_address_of(text(input))),
        "deliveryKey" => out(ledger::mail_delivery_key(input)),
        "messageId" => out(ledger::message_id_of(text(input))),
        "shortSubject" => out(send::short_subject(text(input))),
        "addresses" => out(reconcile::addresses_of(text(input))),
        "normalize" => out((reconcile::normalize_subject(text(input)), reconcile::normalize_body(text(input)))),
        "gmailSearch" => out(reconcile::parse_gmail_search(text(input))),
        "gmailBodies" => out(reconcile::parse_gmail_plain_bodies(text(input))),
        "exchangeSearch" => out(reconcile::parse_exchange_search(text(input))),
        "exchangeText" => out(reconcile::parse_exchange_text(text(input))),
        "pickRow" => {
            let rows: Vec<Value> = read(&input["rows"])?;
            let rows: Vec<ledger::ChatMailRow> = rows
                .iter()
                .map(|r| ledger::ChatMailRow { key: text(&r["key"]).into(), state: text(&r["state"]).into(), digest: r["digest"].as_str().map(str::to_string) })
                .collect();
            let questions: Vec<String> = read(&input["questions"])?;
            Ok(match ledger::pick_chat_mail_row(&rows, &questions) {
                ledger::Picked::Row(row) => json!({ "row": row }),
                ledger::Picked::None => json!("none"),
                ledger::Picked::Mismatch => json!("mismatch"),
            })
        }
        "origin" => {
            let db = Connection::open(text(&input["db"])).map_err(|e| e.to_string())?;
            let ids: Vec<String> = read(&input["ids"])?;
            let found = ledger::origin_of_sent(&db, &ids).map_err(|e| e.to_string())?;
            out(found.map(|(key, session_key)| json!({ "key": key, "sessionKey": session_key })))
        }
        "items" => out(digest_items(input)?),
        "render" => {
            let previous: Option<state::DigestState> = read(&input["previous"])?;
            let list = digest_items(input)?;
            out(render::render_digest(
                &list,
                &render::RenderOptions {
                    clock: read(&input["clock"])?,
                    max_decisions: input["maxDecisions"].as_i64().unwrap_or(5),
                    max_lines: input["maxLines"].as_i64().unwrap_or(28),
                    previous: previous.as_ref(),
                },
            ))
        }
        "parseReply" => {
            let map: Vec<state::DigestEntry> = read(&input["map"])?;
            out(reply::parse_reply(text(&input["text"]), &map))
        }
        "apply" => {
            let state: Option<state::DigestState> = read(&input["state"])?;
            let current: Vec<items::DigestItem> = read(&input["current"])?;
            let poster = Poster(Mutex::default(), read(&input["answers"])?);
            let result = block(apply::apply_reply(text(&input["text"]), state.as_ref(), || current, &poster))?;
            let posted = lock(&poster.0).clone();
            Ok(json!({ "result": result, "posted": posted }))
        }
        "readState" => out(state::read_digest_state(std::path::Path::new(text(input)))),
        "writeState" => {
            let value: state::DigestState = read(&input["state"])?;
            state::write_digest_state(std::path::Path::new(text(&input["file"])), &value).map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        "projectLabel" => {
            let projects: Vec<Project> = input["projects"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(&[])
                .iter()
                .map(|p| Project { id: text(&p["id"]).into(), slug: text(&p["slug"]).into(), name: text(&p["name"]).into() })
                .collect();
            let id = text(&input["projectId"]);
            out(wiring::project_label(&projects, projects.iter().find(|p| p.id == id), id))
        }
        "commentPath" => {
            struct Route(Mutex<Value>);
            impl TasksRoute for Route {
                fn internal_request(&self, method: &str, path: String, headers: &[(&str, &str)], body: String) -> BoxFuture<'_, Result<Option<(u16, Value)>, String>> {
                    let headers: Vec<&str> = headers.iter().map(|(_, v)| *v).collect();
                    *lock(&self.0) = json!({ "method": method, "path": path, "headers": headers, "body": body });
                    Box::pin(std::future::ready(Ok(None)))
                }
            }
            let route = Route(Mutex::default());
            let result = block(service::board_comment_poster(&route, text(&input["projectId"]), text(&input["taskId"]), input["body"].clone()))??;
            let seen = lock(&route.0).clone();
            Ok(json!({ "seen": seen, "ok": result.ok, "status": result.status, "error": result.error }))
        }
        other => Err(format!("unknown operation {other}")),
    }
}
