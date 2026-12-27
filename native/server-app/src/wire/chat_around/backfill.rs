//! `startToolOutputBackfill`: the tool output of rows written before it had its
//! own table is moved out a few rows at a time, two minutes after the boot.

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::Value;
use topics_server_chat::turn::shared_message_blob;
use topics_server_chat_around::ports::{BlockRules, ColumnCodec, DetailSchema, Warnings};
use topics_server_chat_around::tool_output_store::{Backfill, OutputPorts};
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_shared::server::secret_redaction;
use topics_server_shared::shared::{lean_tool_call, prompt_number, tool_call_detail};

use crate::App;

struct Codec;

impl ColumnCodec for Codec {
    fn encode(&self, text: &str) -> Sql {
        shared_message_blob::encode_col(Some(text))
    }
    fn decode(&self, value: &Sql) -> Result<Option<String>, String> {
        topics_server_db::decode_col(value).map_err(|e| e.to_string())
    }
    fn encodes_as_blob(&self, text: &str) -> bool {
        shared_message_blob::encodes_as_blob(text)
    }
    fn machine_marks(&self) -> Vec<String> {
        prompt_number::MACHINE_ROW_KINDS.iter().map(|k| format!("\"kind\":\"{k}\"")).collect()
    }
}

impl DetailSchema for Codec {
    fn parse(&self, detail: &Value) -> Option<Value> {
        tool_call_detail::parse_tool_call_detail(detail).ok()
    }
}

impl BlockRules for Codec {
    fn lean_blocks(&self, blocks: &[Value]) -> Vec<Value> {
        lean_tool_call::lean_blocks(blocks).into_owned()
    }
    fn redact_deep(&self, blocks: Vec<Value>) -> Vec<Value> {
        match secret_redaction::redact_deep(&Value::Array(blocks)).into_owned() {
            Value::Array(blocks) => blocks,
            _ => Vec::new(),
        }
    }
    fn contains_same_string(&self, value: &Value, needle: &str) -> bool {
        lean_tool_call::contains_same_string(value, needle, 0)
    }
}

impl Warnings for Codec {
    fn warn_throttled(&self, _key: &str, message: &str) {
        eprintln!("{message}");
    }
}

pub(super) fn start(app: &Arc<App>) {
    let db = app.ctx.db.clone();
    tokio::spawn(async move {
        let mut backfill = Backfill::default();
        let mut delay = 2 * 60_000;
        loop {
            let due = Instant::now() + Duration::from_millis(delay);
            tokio::time::sleep(Duration::from_millis(delay)).await;
            let late = Instant::now().saturating_duration_since(due).as_millis() as i64;
            let step = db.write(move |connection| {
                let ports = OutputPorts { codec: &Codec, schema: &Codec, rules: &Codec, warnings: &Codec };
                let next = backfill.run(connection, ports, late, now_ms(), &mut |line| eprintln!("{line}"));
                Ok((backfill, next))
            });
            match step.await {
                Ok((kept, Some(next))) => (backfill, delay) = (kept, next.max(0) as u64),
                Ok((_, None)) => return,
                Err(error) => return eprintln!("[tool-outputs] backfill stopped: {error}"),
            }
        }
    });
}
