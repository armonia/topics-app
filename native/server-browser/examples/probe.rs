//! Drive the engine with one JSON command per line on stdin, one JSON answer per
//! line on stdout. Used by `parity/compare.ts` to hold it against Bun's engine.
//!
//! `cargo run --example probe -- <state dir>`

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use topics_server_browser::*;

async fn run(engine: &ChromiumEngine, c: &Value) -> Result<Value, EngineError> {
    let id = c["id"].as_str().unwrap_or("probe");
    let s = |k: &str| c[k].as_str().unwrap_or("").to_owned();
    let n = |k: &str| c[k].as_f64().unwrap_or(0.0);
    let at = Point { x: n("x"), y: n("y") };
    let to = |v: Result<Value, serde_json::Error>| v.map_err(|e| EngineError(e.to_string()));
    Ok(match s("op").as_str() {
        "navigate" => to(serde_json::to_value(engine.navigate(id, &s("url"), c["timeout"].as_u64()).await?))?,
        "resize" => {
            let size = Viewport { width: n("width") as u32, height: n("height") as u32 };
            engine.resize(id, size, c["dsf"].as_f64()).await?;
            Value::Null
        }
        "snapshot" => engine.snapshot(id, None).await?,
        "aria" => to(serde_json::to_value(engine.accessibility_snapshot(id).await?))?,
        "observe" => engine.extract_indexed_elements(id, None).await?,
        "getText" => to(serde_json::to_value(engine.get_text(id, c["ref"].as_u64(), None).await?))?,
        "extract" => engine.extract_fields(id, c["fields"].clone()).await?,
        "eval" => engine.eval_expression(id, &s("expression")).await?,
        "describe" => engine.describe_element_at(id, at, false).await.unwrap_or(Value::Null),
        "resolve" => engine.resolve_element_at(id, at).await.unwrap_or(Value::Null),
        "focused" => engine.focused_field(id).await.unwrap_or(Value::Null),
        "click" => {
            engine.click(id, at, None).await?;
            Value::Null
        }
        "clickSelector" => {
            engine.click_selector(id, &s("selector"), None).await?;
            Value::Null
        }
        "fillSelector" => {
            engine.fill_selector(id, &s("selector"), &s("value")).await?;
            Value::Null
        }
        "type" => {
            engine.type_text(id, &s("text")).await?;
            Value::Null
        }
        "press" => {
            engine.keypress(id, &s("key")).await?;
            Value::Null
        }
        "act" => {
            let action = RefAction::parse(&s("action")).ok_or_else(|| EngineError("unknown action".into()))?;
            let payload = ActPayload { text: c["text"].as_str().map(str::to_owned), value: c["value"].as_str().map(str::to_owned), key: c["key"].as_str().map(str::to_owned) };
            engine.act_by_ref(id, c["ref"].as_u64().unwrap_or(0), action, payload).await?;
            Value::Null
        }
        "back" => to(serde_json::to_value(engine.go_back(id).await?))?,
        "console" => to(serde_json::to_value(engine.console_messages(id).into_iter().map(|m| [m.level, m.text]).collect::<Vec<_>>()))?,
        "network" => Value::Array(engine.network_entries(id)),
        "dialog" => to(serde_json::to_value(engine.last_dialog(id).map(|d| [d.kind, d.message, d.handled])))?,
        "screenshot" => json!(base64::engine::general_purpose::STANDARD.encode(engine.screenshot(id, ScreenshotOptions::default()).await?)),
        "annotated" => {
            let elements = engine.extract_indexed_elements(id, None).await?;
            json!(engine.annotated_screenshot(id, elements, None).await?)
        }
        "exportState" => engine.export_storage_state(id).await?,
        "domMode" => json!(engine.enable_dom_mode(id).await?.map(|events| events.iter().map(|e| e["type"].clone()).collect::<Vec<_>>())),
        "siteData" => engine.site_data_records(id).await,
        "destroy" => {
            engine.destroy_context(id).await?;
            Value::Null
        }
        // Frames of an animating page for `ms`, with their latency.
        "cast" => {
            let started = Instant::now();
            let mut cast = engine.start_screencast(id, ScreencastOptions::default()).await?;
            let (mut frames, mut bytes, mut first) = (0u64, 0u64, None);
            let mut lag = Vec::new();
            let deadline = tokio::time::Instant::now() + Duration::from_millis(c["ms"].as_u64().unwrap_or(3000));
            while let Ok(Some(frame)) = tokio::time::timeout_at(deadline, cast.frames.recv()).await {
                first.get_or_insert(started.elapsed().as_secs_f64() * 1000.0);
                frames += 1;
                bytes += frame.data.len() as u64;
                let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0);
                lag.push((now - frame.metadata.timestamp) * 1000.0);
            }
            engine.stop_screencast(id, Some(cast.viewer)).await;
            lag.sort_by(f64::total_cmp);
            let pick = |q: f64| lag.get(((lag.len() as f64 - 1.0) * q) as usize).copied().unwrap_or(0.0);
            json!({ "frames": frames, "bytes": bytes, "firstFrameMs": first, "lagP50": pick(0.5), "lagP95": pick(0.95) })
        }
        other => return Err(EngineError(format!("unknown op {other}"))),
    })
}

#[tokio::main]
async fn main() {
    let dir = PathBuf::from(std::env::args().nth(1).unwrap_or_else(|| "probe-state".into()));
    let mut cfg = EngineConfig::new(dir.join("data"), dir.join("app"));
    cfg.cdp_port = 0;
    let hooks = EngineHooks {
        broadcast: Arc::new(|id, message| {
            if std::env::var_os("PROBE_EVENTS").is_some() {
                eprintln!("event {id} {message}");
            }
        }),
        ..EngineHooks::default()
    };
    let engine = ChromiumEngine::new(cfg, hooks);
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(command) = serde_json::from_str::<Value>(&line) else { continue };
        let answer = match run(&engine, &command).await {
            Ok(v) => json!({ "ok": v }),
            Err(e) => json!({ "error": e.0 }),
        };
        println!("{answer}");
    }
    engine.close().await;
}
