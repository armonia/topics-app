//! Parity driver of this area: one operation on JSON input, the answers in the
//! shape the TypeScript side gives.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use super::contract::{parse_list_response, parse_read_response, Bells, ListAdapter, ListRequest};
use super::js::{date_parse, str_of};
use super::mailboxes::{self, Mailbox};
use super::rules::{chat_text, client_jobs, prefilter, store as rules};
use super::{address, gmail, imap, read, store};
use crate::ports::inbox::{BoxFuture, BridgeThreads, Gws, ImapRawMessage, ImapSession, PecVerify, WaitWords};

fn run<T>(future: impl std::future::Future<Output = T>) -> Result<T, String> {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())?;
    Ok(runtime.block_on(future))
}

struct Bridge(HashMap<String, String>);
impl BridgeThreads for Bridge {
    fn session_key_of_bridge_thread(&self, id: &str) -> Option<String> {
        self.0.get(id).cloned()
    }
}

/// Stand-in for the waits' helpers, good for short plain values only.
struct PlainWords;
impl WaitWords for PlainWords {
    fn sender_fits(&self, _: &str, _: &str) -> bool {
        false
    }
    fn sender_verified(&self, _: Option<&str>, _: &str, _: &str) -> bool {
        false
    }
    fn flat(&self, value: &str, _: usize) -> String {
        value.to_string()
    }
    fn fence_for(&self, _: &[String]) -> String {
        "```".into()
    }
}

struct Scripted {
    input: Value,
    asked: Mutex<Vec<Value>>,
}

impl ImapSession for Scripted {
    fn open(&self) -> BoxFuture<'_, Result<(String, u64), String>> {
        Box::pin(async move { Ok((str_of(self.input.get("uidValidity")).to_string(), self.input["uidNext"].as_u64().unwrap_or(1))) })
    }
    fn search_from(&self, from_uid: u64) -> BoxFuture<'_, Result<Vec<u64>, String>> {
        self.asked.lock().unwrap_or_else(|p| p.into_inner()).push(json!({ "fromUid": from_uid }));
        let mut uids: Vec<u64> = self.input["messages"].as_array().into_iter().flatten().filter_map(|m| m["uid"].as_u64()).collect();
        uids.sort_unstable();
        let last = uids.last().copied();
        // `UID n:*` answers the last UID even when it is below n.
        Box::pin(async move { Ok(uids.into_iter().filter(|u| *u >= from_uid || Some(*u) == last).collect()) })
    }
    fn search_since(&self, since_ms: i64) -> BoxFuture<'_, Result<Vec<u64>, String>> {
        self.asked.lock().unwrap_or_else(|p| p.into_inner()).push(json!({ "since": since_ms }));
        let uids = self.input["messages"].as_array().into_iter().flatten().filter_map(|m| m["uid"].as_u64()).collect();
        Box::pin(async move { Ok(uids) })
    }
    fn fetch<'a>(&'a self, uids: &'a [u64]) -> BoxFuture<'a, Result<Vec<ImapRawMessage>, String>> {
        self.asked.lock().unwrap_or_else(|p| p.into_inner()).push(json!({ "fetch": uids }));
        Box::pin(async move {
            Ok(self.input["messages"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|m| m["uid"].as_u64().is_some_and(|u| uids.contains(&u)))
                .map(|m| ImapRawMessage { uid: m["uid"].as_u64().unwrap_or(0), internal_date: date_parse(str_of(m.get("internalDate"))), headers: str_of(m.get("headers")).to_string() })
                .collect())
        })
    }
    fn fetch_raw(&self, _: u64) -> BoxFuture<'_, Result<Option<Vec<u8>>, String>> {
        Box::pin(async { Ok(Some(Vec::new())) })
    }
}

struct Verdict(bool);
impl PecVerify for Verdict {
    fn verify<'a>(&'a self, _: &'a [u8], _: &'a str) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async move { Ok(self.0) })
    }
}

impl Gws for Scripted {
    fn call(&self, method: &'static str, params: Value) -> BoxFuture<'_, Result<Value, String>> {
        self.asked.lock().unwrap_or_else(|p| p.into_inner()).push(json!([method, params]));
        let answer = if method == "list" {
            let page: usize = params["pageToken"].as_str().and_then(|t| t.parse().ok()).unwrap_or(0);
            Ok(self.input["pages"][page].clone())
        } else {
            self.input["messages"].get(str_of(params.get("id"))).cloned().ok_or_else(|| "not found".to_string())
        };
        Box::pin(async move { answer })
    }
}

fn request(input: &Value) -> ListRequest {
    ListRequest {
        cursor: input["cursor"].as_str().map(str::to_string),
        since_ms: input["sinceMs"].as_i64().unwrap_or(0),
        limit: input["limit"].as_u64().unwrap_or(100) as usize,
    }
}

fn to_value(value: impl serde::Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

fn step(db: &Connection, step: &Value, boxes: &[Mailbox], bridge: &Bridge, now: i64) -> Result<Value, String> {
    let now = step["at"].as_i64().unwrap_or(now);
    let id = str_of(step.get("id"));
    let mailbox = str_of(step.get("mailbox"));
    let number = |key: &str| step[key].as_i64().unwrap_or(0);
    let sql = |e: topics_server_core::rusqlite::Error| e.to_string();
    let rule = |e: crate::api::Refused| e.0;
    match str_of(step.get("op")) {
        "validate" => rules::validate_rule(&step["input"], boxes, bridge)
            .map(|c| json!({ "box": c.mailbox.name, "name": c.name, "condition": c.condition, "actions": c.actions, "stop": c.stop, "enabled": c.enabled }))
            .map_err(rule),
        "create" => to_value(rules::create_rule(db, id, &step["input"], boxes, bridge, now).map_err(rule)?),
        "update" => to_value(rules::update_rule(db, id, &step["input"], boxes, bridge).map_err(rule)?),
        "remove" => to_value(rules::remove_rule(db, id).map_err(rule)?),
        "move" => to_value(rules::move_rule(db, id, step["position"].as_f64().unwrap_or(f64::NAN)).map_err(rule)?),
        "list" => to_value(rules::list_rules(db, step["mailbox"].as_str()).map_err(rule)?),
        "state" => to_value(store::read_state(db, mailbox).map_err(sql)?),
        "lease" => to_value(store::take_lease(db, mailbox, str_of(step.get("owner")), now, number("ttl")).map_err(sql)?),
        "release" => store::release_lease(db, mailbox, str_of(step.get("owner"))).map(|()| Value::Null).map_err(sql),
        "bell" => store::record_bell(db, mailbox, now).map(|()| Value::Null).map_err(sql),
        "failure" => store::record_failure(db, mailbox, str_of(step.get("message")), now).map(|()| Value::Null).map_err(sql),
        "commit" => {
            let response = parse_list_response(str_of(step.get("stdout"))).map_err(|e| e.0)?;
            let found = boxes.iter().find(|b| b.name == mailbox);
            let round = store::CommitRound { mailbox, messages: &response.messages, cursor: response.cursor.as_deref(), now_ms: now, lease_owner: step["leaseOwner"].as_str() };
            let own = |from: &str| found.is_some_and(|b| mailboxes::is_own_address(b, from));
            let rules_on = found.is_some_and(|b| b.rules_enabled);
            to_value(store::commit_round(db, &round, &own, &|c, fresh| rules::owe_messages(c, fresh, now, rules_on).map_err(|e| e.to_string()))?)
        }
        "owed" => to_value(rules::owed_messages(db, 50).map_err(sql)?),
        "clear" => rules::clear_owed(db, number("row")).map(|()| Value::Null).map_err(sql),
        "sentIds" => to_value(rules::sent_ids_for(db, mailbox, str_of(step.get("inReplyTo"))).map_err(sql)?),
        "answersOwn" => to_value(rules::answers_own_mail(db, mailbox, step["inReplyTo"].as_str()).map_err(sql)?),
        "facts" => to_value(rules::message_facts(db, number("row")).map_err(sql)?),
        "plan" => {
            let found = rules::list_rules(db, None).map_err(rule)?.into_iter().find(|r| r.id == id).ok_or("no rule")?;
            let message = rules::owed_messages(db, 50).map_err(sql)?.into_iter().find(|m| m.row_id == number("row")).ok_or("no message")?;
            to_value(rules::plan_action(db, &found, &message, number("index") as usize, now).map_err(sql)?)
        }
        "pending" => to_value(rules::pending_actions(db, 100).map_err(sql)?),
        "close" => to_value(rules::close_action(db, number("row"), str_of(step.get("status")), step["detail"].as_str(), now).map_err(sql)?),
        "history" => to_value(rules::action_history(db, step["limit"].as_i64().unwrap_or(100)).map_err(sql)?),
        "search" => {
            let query = &step["query"];
            let query = read::SearchQuery {
                mailbox: str_of(query.get("mailbox")).into(),
                from: str_of(query.get("from")).into(),
                subject_contains: str_of(query.get("subjectContains")).into(),
                since: str_of(query.get("since")).into(),
                limit: query["limit"].as_f64(),
            };
            to_value(read::search_mail(db, boxes, &query).map_err(rule)?)
        }
        "framed" => to_value(read::framed_body(db, mailbox, id, str_of(step.get("body"))).map_err(sql)?),
        other => Err(format!("unknown step {other}")),
    }
}

pub fn drive(op: &str, input: &Value) -> Result<Value, String> {
    let text = |key: &str| str_of(input.get(key));
    match op {
        "address" => {
            let value = text("value");
            Ok(json!({ "addresses": address::addresses_of(value), "sender": address::sender_address_of(value), "domain": address::domain_of(value) }))
        }
        "mailboxes" => {
            let env: Vec<(String, String)> = input["env"].as_array().into_iter().flatten().map(|a| (str_of(a.get("name")).into(), str_of(a.get("address")).into())).collect();
            let boxes = mailboxes::merge_mailboxes(mailboxes::parse_mailboxes(input["raw"].as_str()), &env);
            let readable: Vec<bool> = boxes.iter().map(mailboxes::is_readable).collect();
            let own: Vec<bool> = boxes.iter().map(|b| mailboxes::is_own_address(b, text("from"))).collect();
            Ok(json!({ "boxes": to_value(&boxes)?, "readable": readable, "own": own, "whole": mailboxes::is_whole_address(text("from")) }))
        }
        "listResponse" => to_value(parse_list_response(text("stdout")).map_err(|e| e.0)?),
        "readResponse" => to_value(parse_read_response(text("stdout")).map_err(|e| e.0)?),
        "bells" => {
            let (mut bells, mut count) = (Bells::default(), 0);
            for chunk in input["chunks"].as_array().into_iter().flatten().filter_map(Value::as_str) {
                bells.push(chunk.as_bytes(), &mut || count += 1);
            }
            bells.finish(&mut || count += 1);
            Ok(json!(count))
        }
        "date" => Ok(json!(date_parse(text("value")))),
        "words" => Ok(json!(imap::decode_words(text("value")))),
        "headers" => Ok(json!(imap::parse_header_block(text("raw")))),
        "imapList" => {
            let session = Arc::new(Scripted { input: input.clone(), asked: Mutex::default() });
            let options = imap::ImapListOptions {
                pec_authserv: input["pec"].as_str().map(str::to_string),
                pec_verify: input["verify"].as_bool().map(|ok| Arc::new(Verdict(ok)) as Arc<dyn PecVerify>),
            };
            let list = imap::ImapList { session: session.clone(), options };
            let answer = run(list.list(request(&input["request"])))?.map_err(|e| e.0)?;
            let asked = session.asked.lock().unwrap_or_else(|p| p.into_inner()).clone();
            Ok(json!({ "answer": to_value(answer)?, "asked": asked }))
        }
        "gmailList" => {
            let gws = Arc::new(Scripted { input: input.clone(), asked: Mutex::default() });
            let list = gmail::GmailList { gws: gws.clone() };
            let answer = run(list.list(request(&input["request"])))?.map_err(|e| e.0)?;
            let calls = gws.asked.lock().unwrap_or_else(|p| p.into_inner()).iter().filter(|c| c[0] == "list").cloned().collect::<Vec<_>>();
            Ok(json!({ "answer": to_value(answer)?, "lists": calls }))
        }
        "prefilter" => Ok(json!({ "critical": prefilter::is_critical_subject(text("subject")), "skips": prefilter::skips_model(text("from"), text("subject")) })),
        "frame" => Ok(json!(read::frame_mail_text(text("text")))),
        "chatText" => {
            let reason = match input["replyTo"].as_str() {
                Some(id) => chat_text::Reason::ReplyTo(id),
                None => chat_text::Reason::Rule(text("rule")),
            };
            let facts = chat_text::ChatMailFacts {
                reason,
                mailbox: text("mailbox"),
                from: text("from"),
                subject: text("subject"),
                received_at: text("receivedAt"),
                message_id: text("messageId"),
                snippet: text("snippet"),
                verified: input["verified"] == Value::Bool(true),
                brief: input["brief"].as_str(),
            };
            Ok(json!(chat_text::chat_mail_text(&PlainWords, &facts)))
        }
        "clientJobs" => {
            let jobs = client_jobs::legacy_table_to_jobs(&input["table"])?;
            Ok(json!({ "jobs": jobs, "rules": client_jobs::client_jobs_to_rules(&jobs, input["label"].as_str()) }))
        }
        "python" => Ok(Value::Object(client_jobs::python_dict_constant(text("source"), text("name"))?)),
        "script" => {
            let db = Connection::open(text("db")).map_err(|e| e.to_string())?;
            let boxes = mailboxes::parse_mailboxes(input["mailboxes"].as_str());
            let bridge = Bridge(input["bridge"].as_object().into_iter().flatten().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect());
            let now = input["now"].as_i64().unwrap_or(0);
            let answers = input["steps"].as_array().into_iter().flatten().map(|s| match step(&db, s, &boxes, &bridge, now) {
                Ok(value) => json!({ "ok": value }),
                Err(message) => json!({ "err": message }),
            });
            Ok(Value::Array(answers.collect()))
        }
        _ => Err(format!("unknown operation {op}")),
    }
}
