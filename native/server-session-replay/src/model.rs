//! The model's part: an Anthropic endpoint on loopback that answers each request
//! of the conversation with the next round of the recording.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;

use serde_json::{json, Value};

use crate::measure::{Cache, Weight};
use crate::recording::{filler, Round};

/// The file the tool calls read from: it stands in the project the server opens.
pub const FILLER_FILE: &str = "filler.txt";

pub struct Asked {
    pub arrived: Instant,
    pub answered: Instant,
    pub weight: Weight,
    pub model: String,
}

#[derive(Default)]
pub struct Heard {
    /// The requests of the conversation, in order.
    pub asked: Vec<Asked>,
    /// Requests that are not the conversation: a title, a summary. Their tokens.
    pub aside: Vec<usize>,
    /// Requests past the end of the recording.
    pub unexpected: usize,
    rounds: std::collections::VecDeque<Round>,
    cache: Cache,
    calls: usize,
}

pub struct FakeModel {
    pub url: String,
    heard: Arc<Mutex<Heard>>,
}

impl FakeModel {
    pub fn start(rounds: impl IntoIterator<Item = Round>) -> std::io::Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let url = format!("http://{}", listener.local_addr()?);
        let heard = Arc::new(Mutex::new(Heard { rounds: rounds.into_iter().collect(), ..Heard::default() }));
        let shared = heard.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let heard = shared.clone();
                std::thread::spawn(move || serve(stream, &heard));
            }
        });
        Ok(Self { url, heard })
    }

    pub fn heard(&self) -> MutexGuard<'_, Heard> {
        self.heard.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Every round of the recording was asked for.
    pub fn finished(&self) -> bool {
        self.heard().rounds.is_empty()
    }
}

/// `None` when the caller left before a whole request.
fn read_request(stream: &TcpStream) -> Option<(String, Vec<u8>)> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut first = String::new();
    if reader.read_line(&mut first).ok()? == 0 {
        return None;
    }
    let mut length = 0;
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).ok()? == 0 {
            return None;
        }
        if let Some(value) = header.to_ascii_lowercase().strip_prefix("content-length:") {
            length = value.trim().parse().ok()?;
        }
        if header.trim().is_empty() {
            break;
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).ok()?;
    Some((first, body))
}

fn serve(mut stream: TcpStream, heard: &Mutex<Heard>) {
    let Some((first, body)) = read_request(&stream) else { return };
    let arrived = Instant::now();
    let path = first.split_whitespace().nth(1).unwrap_or_default();
    let path = path.split('?').next().unwrap_or_default();
    let body: Value = serde_json::from_slice(&body).unwrap_or_default();
    let (kind, answer) = match path {
        "/v1/messages" => {
            let message = heard.lock().unwrap_or_else(|e| e.into_inner()).answer(&body, arrived);
            if body["stream"] == true { ("text/event-stream", events(&message)) } else { ("application/json", message.to_string()) }
        }
        "/v1/messages/count_tokens" => ("application/json", json!({ "input_tokens": Cache::default().ask(&body).total() }).to_string()),
        _ => ("application/json", "{}".into()),
    };
    let head = format!("HTTP/1.1 200 OK\r\ncontent-type: {kind}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", answer.len());
    let _ = stream.write_all((head + &answer).as_bytes());
}

/// The name the shell tool has here: `bash` in the native engine, `Bash` in the CLI.
fn shell(body: &Value) -> Option<String> {
    let names = body["tools"].as_array()?.iter().filter_map(|t| t["name"].as_str());
    names.into_iter().find(|n| n.eq_ignore_ascii_case("bash")).map(str::to_string)
}

impl Heard {
    fn answer(&mut self, body: &Value, arrived: Instant) -> Value {
        let model = body["model"].as_str().unwrap_or_default().to_string();
        let Some(shell) = shell(body) else {
            let weight = Cache::default().ask(body);
            self.aside.push(weight.total());
            return message(&model, vec![json!({ "type": "text", "text": "Recorded session" })], &weight, 5);
        };
        let weight = self.cache.ask(body);
        let round = self.rounds.pop_front().unwrap_or_else(|| {
            self.unexpected += 1;
            Round { text: 4, calls: Vec::new() }
        });
        let mut content = Vec::new();
        if round.text > 0 || round.calls.is_empty() {
            content.push(json!({ "type": "text", "text": filler(round.text.max(1)) }));
        }
        for call in &round.calls {
            self.calls += 1;
            let command = format!("head -c {} {FILLER_FILE} #", call.result);
            let rest = call.args.saturating_sub(command.len());
            // One line: the rest of the arguments is a comment of the command.
            let command = command + &filler(rest).replace('\n', " ");
            content.push(json!({ "type": "tool_use", "id": format!("toolu_{:020}", self.calls), "name": shell, "input": { "command": command } }));
        }
        let output = content.iter().map(|b| b.to_string().len()).sum();
        let mut answer = message(&model, content, &weight, crate::measure::tokens(output));
        // Claude Code joins the messages that share an id.
        answer["id"] = json!(format!("msg_{:020}", self.asked.len() + 1));
        self.asked.push(Asked { arrived, answered: Instant::now(), weight, model });
        answer
    }
}

fn message(model: &str, content: Vec<Value>, weight: &Weight, output: usize) -> Value {
    let stop = if content.iter().any(|b| b["type"] == "tool_use") { "tool_use" } else { "end_turn" };
    json!({
        "id": "msg_replay", "type": "message", "role": "assistant", "model": model, "content": content, "stop_reason": stop, "stop_sequence": null,
        "usage": { "input_tokens": weight.fresh, "cache_read_input_tokens": weight.read, "cache_creation_input_tokens": weight.written, "output_tokens": output },
    })
}

fn events(message: &Value) -> String {
    let mut start = message.clone();
    start["content"] = json!([]);
    start["stop_reason"] = Value::Null;
    let mut events = vec![json!({ "type": "message_start", "message": start })];
    for (n, block) in message["content"].as_array().into_iter().flatten().enumerate() {
        let (open, delta) = if block["type"] == "tool_use" {
            (json!({ "type": "tool_use", "id": block["id"], "name": block["name"], "input": {} }), json!({ "type": "input_json_delta", "partial_json": block["input"].to_string() }))
        } else {
            (json!({ "type": "text", "text": "" }), json!({ "type": "text_delta", "text": block["text"] }))
        };
        events.push(json!({ "type": "content_block_start", "index": n, "content_block": open }));
        events.push(json!({ "type": "content_block_delta", "index": n, "delta": delta }));
        events.push(json!({ "type": "content_block_stop", "index": n }));
    }
    events.push(json!({ "type": "message_delta", "delta": { "stop_reason": message["stop_reason"], "stop_sequence": null }, "usage": message["usage"] }));
    events.push(json!({ "type": "message_stop" }));
    events.iter().map(|e| format!("event: {}\ndata: {e}\n\n", e["type"].as_str().unwrap_or_default())).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::recording::Call;

    fn ask(url: &str, body: &Value) -> String {
        let mut stream = TcpStream::connect(url.trim_start_matches("http://")).unwrap();
        let body = body.to_string();
        write!(stream, "POST /v1/messages?beta=true HTTP/1.1\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        answer
    }

    #[test]
    fn the_rounds_come_in_order_and_a_title_takes_none() {
        let calls = vec![Call { args: 80, result: 1_000 }];
        let model = FakeModel::start([Round { text: 0, calls }, Round { text: 12, calls: vec![] }]).unwrap();
        let body = json!({ "model": "m", "stream": true, "tools": [{ "name": "Bash" }], "messages": [{ "role": "user", "content": "go" }] });
        assert!(ask(&model.url, &json!({ "model": "m", "messages": [{ "role": "user", "content": "a title" }] })).contains("Recorded session"));
        let first = ask(&model.url, &body);
        assert!(first.contains("head -c 1000 filler.txt #") && first.contains("\"stop_reason\":\"tool_use\"") && first.contains("\"name\":\"Bash\""), "{first}");
        assert!(!model.finished());
        assert!(ask(&model.url, &body).contains("end_turn"));
        assert!(model.finished());
        ask(&model.url, &body);
        let heard = model.heard();
        assert_eq!((heard.asked.len(), heard.aside.len(), heard.unexpected), (3, 1, 1));
    }
}
