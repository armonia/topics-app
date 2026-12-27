//! Parity driver of the tool results modules. The traits of `ports` are faked
//! here: what Bun computes with other entries' code arrives in the arguments.

use std::cell::RefCell;

use serde_json::{json, Map, Value};
use topics_server_chat_around::block_persist_throttle::{BlockPersistThrottle, WriteError};
use topics_server_chat_around::closed_outside::{self, Interruption};
use topics_server_chat_around::crashed_turn_notice::{self as notice, CrashedTurnRow};
use topics_server_chat_around::media_ownership::{attribute_media, TurnToolTrace};
use topics_server_chat_around::media_size::{image_paths_of, jpeg_orientation, media_file_of, MediaSizer};
use topics_server_chat_around::ports::*;
use topics_server_chat_around::reattach_merge::{self as merge, MergePhase, ReattachProduced, RowSnapshot};
use topics_server_chat_around::relocate_pane::{self as relocate, PaneToMove, RelocationRequest};
use topics_server_chat_around::tool_output_store::{self as store, OutputPorts};
use topics_server_chat_around::{final_text_tail, live_tool_tail, project_listing, tool_call_times, tool_finalize_status, tool_grants};
use topics_server_core::rusqlite::{types::Value as SqlValue, Connection};

struct Codec;

impl ColumnCodec for Codec {
    fn encode(&self, text: &str) -> SqlValue {
        match zstd::bulk::compress(text.as_bytes(), 3) {
            Ok(blob) if self.encodes_as_blob(text) => SqlValue::Blob(blob),
            _ => SqlValue::Text(text.into()),
        }
    }
    fn decode(&self, value: &SqlValue) -> Result<Option<String>, String> {
        match value {
            SqlValue::Null => Ok(None),
            SqlValue::Text(text) => Ok(Some(text.clone())),
            SqlValue::Blob(blob) => zstd::stream::decode_all(&blob[..])
                .map(|raw| Some(String::from_utf8_lossy(&raw).into_owned()))
                .map_err(|e| e.to_string()),
            other => Ok(Some(format!("{other:?}"))),
        }
    }
    fn encodes_as_blob(&self, text: &str) -> bool {
        (text.encode_utf16().count() >= 512 || text.contains("\"movedOutput\":")) && !self.machine_marks().iter().any(|m| text.contains(m.as_str()))
    }
    fn machine_marks(&self) -> Vec<String> {
        vec!["\"kind\":\"goal-nudge\"".into()]
    }
}

/// `[[detail, parsed or null], ..]`, computed by the real schema in the test.
struct Schema(Vec<Value>);

impl DetailSchema for Schema {
    fn parse(&self, detail: &Value) -> Option<Value> {
        self.0.iter().find(|pair| pair[0] == *detail).map(|pair| pair[1].clone()).filter(|v| !v.is_null())
    }
}

struct Rules;

impl BlockRules for Rules {
    fn lean_blocks(&self, blocks: &[Value]) -> Vec<Value> {
        blocks.to_vec()
    }
    fn redact_deep(&self, blocks: Vec<Value>) -> Vec<Value> {
        blocks
    }
    fn contains_same_string(&self, value: &Value, needle: &str) -> bool {
        fn walk(value: &Value, needle: &str, depth: usize) -> bool {
            match value {
                Value::String(s) => s == needle,
                Value::Object(o) if depth < 2 => o.values().any(|v| walk(v, needle, depth + 1)),
                Value::Array(a) if depth < 2 => a.iter().any(|v| walk(v, needle, depth + 1)),
                _ => false,
            }
        }
        walk(value, needle, 0)
    }
}

struct Quiet;

impl Warnings for Quiet {
    fn warn_throttled(&self, _: &str, _: &str) {}
}

struct Shapes(Value);

impl ImageShapes for Shapes {
    fn shape(&self, file: &str) -> Option<ImageShape> {
        let s = self.0.get(file)?;
        Some(ImageShape {
            width: s["width"].as_f64()?,
            height: s["height"].as_f64()?,
            vector: s["vector"].as_bool().unwrap_or(false),
            format: s["format"].as_str().map(str::to_owned),
        })
    }
}

struct Allowed(Vec<String>);

impl MediaPaths for Allowed {
    fn is_path_allowed(&self, file: &str) -> bool {
        self.0.iter().any(|prefix| file.starts_with(prefix.as_str()))
    }
}

struct Keys;

impl ProjectKeys for Keys {
    fn project_panes_key(&self, dir: &str) -> String {
        let mut hash: i32 = 0;
        for unit in dir.encode_utf16() {
            hash = i32::from(unit).wrapping_add(hash.wrapping_shl(5).wrapping_sub(hash));
        }
        let mut n = i64::from(hash).unsigned_abs();
        let mut out = Vec::new();
        loop {
            out.push(std::char::from_digit((n % 36) as u32, 36).unwrap_or('0'));
            n /= 36;
            if n == 0 {
                break;
            }
        }
        format!("topics-project-panes-{}", out.iter().rev().collect::<String>())
    }
}

#[derive(Default)]
struct Outside {
    topic: Option<String>,
    frames: RefCell<Vec<Value>>,
}

impl ClosedOutsidePorts for Outside {
    fn timeline_with_interrupted_verdict(&self, blocks: Option<&Value>, interruption: &Value) -> Option<Vec<Value>> {
        let blocks = blocks?.as_array().filter(|b| !b.is_empty() && !b.iter().any(|x| x["kind"] == "error"))?;
        let mut out = blocks.clone();
        let text = interruption["text"].as_str()?.trim_start_matches("\u{26a0}\u{fe0f}").trim();
        out.push(json!({ "kind": "error", "text": text, "cause": interruption["cause"], "at": interruption["at"] }));
        Some(out)
    }
    fn explain_cut_turn(&self, _: &Connection, _: &str) {}
    fn topic_id_of_session(&self, _: &str) -> Option<String> {
        self.topic.clone()
    }
    fn thread_changed_frame(&self, topic_id: &str, session_key: &str) -> Value {
        json!({ "type": "topic:updated", "topic": { "id": topic_id, "sessionKey": session_key }, "threadChanged": true })
    }
    fn broadcast_to_all(&self, frame: Value) {
        self.frames.borrow_mut().push(frame);
    }
}

struct Topics(Vec<Value>);

impl ProjectTopics for Topics {
    fn topic_ids_in_project(&self, project: &str) -> Vec<String> {
        self.0.iter().filter(|t| t["projectPath"] == project).filter_map(|t| t["id"].as_str().map(str::to_owned)).collect()
    }
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        self.0.iter().find(|t| t["id"] == id).cloned()
    }
}

struct Causes;

impl AbortCauses for Causes {
    fn machine_stop_tool_error(&self, cause: &str) -> Option<String> {
        match cause {
            "stall" => Some("Fermato: il turno è stato riciclato perché sembrava fermo".into()),
            _ => None,
        }
    }
}

fn text(v: &Value) -> Option<String> {
    v.as_str().map(str::to_owned)
}

fn str_of(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn items(v: &Value) -> Vec<Value> {
    v.as_array().cloned().unwrap_or_default()
}

fn strings(v: &Value) -> Vec<String> {
    items(v).iter().filter_map(text).collect()
}

fn row(v: &Value) -> Option<CrashedTurnRow> {
    v.is_object().then(|| CrashedTurnRow {
        content: str_of(&v["content"]).into(),
        tool_calls_json: text(&v["toolCallsJson"]),
        blocks_json: text(&v["blocksJson"]),
    })
}

fn snapshot(v: &Value) -> RowSnapshot {
    RowSnapshot {
        content: str_of(&v["content"]).into(),
        thinking: text(&v["thinking"]),
        tool_calls_json: text(&v["toolCallsJson"]),
        blocks_json: text(&v["blocksJson"]),
    }
}

fn column(value: &SqlValue) -> Value {
    match value {
        SqlValue::Null => Value::Null,
        SqlValue::Blob(_) => json!({ "blob": Codec.decode(value).ok().flatten() }),
        SqlValue::Text(t) => json!({ "text": t }),
        other => json!(format!("{other:?}")),
    }
}

fn open(path: &Value) -> Result<Connection, String> {
    let db = Connection::open(str_of(path)).map_err(|e| e.to_string())?;
    db.pragma_update(None, "foreign_keys", true).map_err(|e| e.to_string())?;
    Ok(db)
}

pub fn call(name: &str, args: &[Value]) -> Result<Value, String> {
    let arg = |i: usize| args.get(i).unwrap_or(&Value::Null);
    let said = |e: &dyn std::fmt::Display| e.to_string();
    let ports = |schema: &'static Schema| OutputPorts { codec: &Codec, schema, rules: &Rules, warnings: &Quiet };
    // A schema table lives as long as the driver: a test process.
    let schema = |v: &Value| -> &'static Schema { Box::leak(Box::new(Schema(items(v)))) };
    Ok(match name {
        "keepFirstTimes" => tool_call_times::keep_first_times((!arg(0).is_null()).then_some(arg(0)), arg(1).clone()),
        "toolTimesOfRow" => {
            let mut times: Vec<_> = tool_call_times::tool_times_of_row(arg(0).as_str(), arg(1).as_str()).into_iter().collect();
            times.sort_by(|a, b| a.0.cmp(&b.0));
            Value::Array(times.into_iter().map(|(id, t)| json!([id, t.started_at, t.ended_at])).collect())
        }
        "failedToolText" => json!(tool_finalize_status::failed_tool_text(str_of(arg(0)), arg(1).as_str())),
        "toolOutcome" => {
            let turn_end = arg(1);
            let out = tool_finalize_status::tool_outcome_at_turn_end(&Causes, str_of(arg(0)), turn_end["end"].as_str(), turn_end["cause"].as_str(), arg(2).as_str());
            let mut o = Map::new();
            o.insert("status".into(), out.status.into());
            if let Some(e) = out.error {
                o.insert("error".into(), e.into());
            }
            Value::Object(o)
        }
        "grantMatches" => json!(tool_grants::grant_matches(str_of(arg(0)), str_of(arg(1)))),
        "decideGrant" => json!(tool_grants::decide_grant(str_of(arg(0)), &strings(arg(1)))),
        "addGrant" => json!(tool_grants::add_tool_grant(&open(arg(0))?, str_of(arg(1)), arg(2).as_str(), arg(3).as_i64().unwrap_or(0))),
        "removeGrant" => json!(tool_grants::remove_tool_grant(&open(arg(0))?, str_of(arg(1)))),
        "listGrants" => Value::Array(tool_grants::list_tool_grants(&open(arg(0))?)),
        "capTail" => json!(live_tool_tail::cap_live_tool_tail(str_of(arg(0)))),
        "missingFinalText" => json!(final_text_tail::missing_final_text(str_of(arg(0)), &items(arg(1)), arg(2).as_str())),
        "nativeResultText" => json!(final_text_tail::native_result_text(arg(0).as_str(), Some(arg(1)))),
        "shortErrorDetail" => json!(notice::short_error_detail(str_of(arg(0)))),
        "crashedTurnNotice" => json!(notice::crashed_turn_notice(row(arg(0)).as_ref(), str_of(arg(1)))),
        "sendFailureNotice" => json!(notice::send_failure_notice(row(arg(0)).as_ref(), str_of(arg(1)))),
        "rowCarriesWork" => json!(notice::row_carries_work(row(arg(0)).as_ref())),
        "replayedView" => json!(merge::replayed_view((!arg(0).is_null()).then(|| snapshot(arg(0))).as_ref(), &items(arg(1)))),
        "merge" => {
            let produced = ReattachProduced {
                content: str_of(&arg(1)["content"]).into(),
                thinking: text(&arg(1)["thinking"]),
                tracked_tools: arg(1)["trackedTools"].as_u64().unwrap_or(0) as usize,
                blocks: items(&arg(1)["blocks"]),
            };
            let phase = if arg(2) == "progress" { MergePhase::Progress } else { MergePhase::Final };
            let m = merge::merge_reattached_row(&snapshot(arg(0)), &produced, phase);
            let mut o = Map::new();
            o.insert("content".into(), m.content.into());
            if let Some(t) = m.thinking {
                o.insert("thinking".into(), t.into());
            }
            if let Some(t) = m.tool_calls_json {
                o.insert("toolCallsJson".into(), t.into());
            }
            if let Some(b) = m.blocks {
                o.insert("blocks".into(), b.into());
            }
            o.insert("nothingNew".into(), m.nothing_new.into());
            Value::Object(o)
        }
        "attribute" => {
            let tools: Vec<_> = items(arg(1))
                .iter()
                .map(|t| TurnToolTrace { name: text(&t["name"]), args: t.get("args").cloned(), result: text(&t["result"]) })
                .collect();
            let out = attribute_media(&strings(arg(0)), &tools);
            json!({ "propri": out.own, "altrui": out.others })
        }
        "throttle" => {
            // ops: ["persist", size, force, failures] | ["flush", failures]
            let failures = RefCell::new(0u64);
            let mut throttle = BlockPersistThrottle::new(|| {
                let mut left = failures.borrow_mut();
                if *left == 0 {
                    return Ok(());
                }
                *left -= 1;
                Err(WriteError { busy: false, message: "boom".into() })
            });
            let mut log = Vec::new();
            for op in items(arg(0)) {
                let ok = match str_of(&op[0]) {
                    "persist" => {
                        *failures.borrow_mut() = op[3].as_u64().unwrap_or(0);
                        throttle.persist(op[1].as_f64().unwrap_or(0.0), op[2].as_bool().unwrap_or(false), 0).is_ok()
                    }
                    "dispose" => {
                        throttle.dispose();
                        true
                    }
                    _ => {
                        *failures.borrow_mut() = op[1].as_u64().unwrap_or(0);
                        throttle.flush().is_ok()
                    }
                };
                log.push(json!([ok, throttle.has_pending(), throttle.stats.writes, throttle.stats.deferred]));
            }
            Value::Array(log)
        }
        "imagePaths" => json!(image_paths_of(arg(0))),
        "jpegOrientation" => {
            let bytes: Vec<u8> = items(arg(0)).iter().filter_map(Value::as_u64).map(|b| b as u8).collect();
            json!(jpeg_orientation(&bytes))
        }
        "mediaFileOf" => json!(media_file_of(str_of(arg(0)), str_of(arg(1)), &Allowed(strings(arg(2))))),
        "withMediaSizes" => MediaSizer::default().with_media_sizes(arg(0).clone(), str_of(arg(1)), &Allowed(strings(arg(2))), &Shapes(arg(3).clone())),
        "split" => match store::split_tool_outputs(&items(arg(0)), schema(arg(1)), &Rules) {
            None => Value::Null,
            Some((blocks, moved)) => json!({ "blocks": blocks, "moved": moved.into_iter().collect::<std::collections::BTreeMap<_, _>>() }),
        },
        "restore" => {
            let mut blocks = items(arg(0));
            let stored = arg(1).as_object().cloned().unwrap_or_default().into_iter().collect();
            let only = arg(2).is_array().then(|| strings(arg(2)).into_iter().collect());
            let missing = store::restore_tool_outputs(&mut blocks, &stored, only.as_ref());
            json!({ "blocks": blocks, "missing": missing })
        }
        // db, id, blocks, final, schema
        "writeSplitRow" => {
            let db = open(arg(0))?;
            let ports = ports(schema(arg(4)));
            let id = str_of(arg(1));
            let col = store::blocks_column(ports, arg(2).as_array().map(Vec::as_slice), arg(3).as_bool().unwrap_or(false));
            store::write_split_row(&db, ports, id, &col, &mut |value| {
                db.execute("UPDATE messages SET blocks = ?1 WHERE id = ?2", (value, id)).map(|_| ())
            })
            .map_err(|e| said(&e))?;
            json!({ "value": column(&col.value), "whole": column(&col.whole(&Codec)) })
        }
        "restoreBlocksJson" => {
            let db = open(arg(0))?;
            json!(store::restore_blocks_json(&db, ports(schema(&Value::Null)), str_of(arg(1)), text(arg(2))).map_err(|e| said(&e))?)
        }
        // db, maxRows, schema
        "backfill" => {
            let db = open(arg(0))?;
            let t = store::backfill_tool_outputs_tick(&db, ports(schema(arg(2))), arg(1).as_u64().unwrap_or(0) as usize, 60_000, 0).map_err(|e| said(&e))?;
            json!({ "scanned": t.scanned, "split": t.split, "movedChars": t.moved_chars, "done": t.done })
        }
        "splitStored" => {
            let db = open(arg(0))?;
            store::split_stored_tool_outputs(&db, ports(schema(arg(2))), str_of(arg(1))).map_err(|e| said(&e))?;
            Value::Null
        }
        "finalizeStaleRow" => {
            let db = open(arg(0))?;
            let i = &arg(3);
            let interruption = Interruption { text: str_of(&i["text"]).into(), cause: str_of(&i["cause"]).into(), at: str_of(&i["at"]).into() };
            closed_outside::finalize_stale_row(&db, &Outside::default(), &Codec, str_of(arg(1)), arg(2).as_str(), &interruption).map_err(|e| said(&e))?;
            Value::Null
        }
        "endReattachLeg" => {
            let db = open(arg(0))?;
            let outside = Outside { topic: text(arg(3)), ..Default::default() };
            let end = closed_outside::end_reattach_leg(&db, &outside, str_of(arg(1)), arg(2).as_str());
            json!({ "out": { "relit": end.relit, "closed": end.closed }, "frames": outside.frames.into_inner() })
        }
        "listProject" => {
            let db = open(arg(0))?;
            let mut topic = arg(2).clone();
            let listed = if arg(3) == true {
                project_listing::list_for_project_gesture(&db, &mut topic)
            } else {
                project_listing::list_if_only_project_chat(&db, &Topics(items(arg(1))), &mut topic)
            };
            json!({ "marked": listed, "topic": topic })
        }
        // db, request, dir, now
        "relocate" => {
            let db = open(arg(0))?;
            let request = RelocationRequest {
                panes: items(&arg(1)["panes"])
                    .iter()
                    .map(|p| PaneToMove { id: str_of(&p["id"]).into(), fallback: p.get("fallback").cloned() })
                    .collect(),
                chat_topic_ids: strings(&arg(1)["chatTopicIds"]),
            };
            let mut frames = Vec::new();
            let out = relocate::relocate_into_project(&db, &Keys, &mut |f| frames.push(f), &request, str_of(arg(2)), arg(3).as_i64().unwrap_or(0))
                .map_err(|e| said(&e))?;
            json!({ "out": { "membershipKey": out.membership_key, "movedPaneIds": out.moved_pane_ids, "movedTopicIds": out.moved_topic_ids }, "frames": frames })
        }
        other => return Err(format!("unknown function {other}")),
    })
}
