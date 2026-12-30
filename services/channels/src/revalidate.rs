//! A GET that remembers the `ETag` of what it read: the next one sends it back,
//! and a 304 hands out the same value without the body crossing the socket.
//! Whoever waits for an answer re-reads the thread of its chat every few seconds.

use std::collections::VecDeque;
use std::sync::Mutex;

use serde_json::Value;

/// How many answers are kept: one per chat being waited on, the oldest leaves.
const KEPT: usize = 32;

/// ureq stops at 10 MB by default, and 100 messages of a long chat weigh more.
const MAX_REPLY_BYTES: u64 = 128 * 1024 * 1024;

static HELD: Mutex<VecDeque<(String, String, Value)>> = Mutex::new(VecDeque::new());

/// The status and the body of `request` to `url`. A route that sends no `ETag`
/// behaves as a plain GET.
pub(crate) fn get(mut request: ureq::RequestBuilder<ureq::typestate::WithoutBody>, url: &str) -> Result<(u16, Result<Value, ureq::Error>), ureq::Error> {
    let held = lock().iter().find(|(at, ..)| at == url).map(|(_, tag, value)| (tag.clone(), value.clone()));
    if let Some((tag, _)) = &held {
        request = request.header("if-none-match", tag);
    }
    let mut response = request.call()?;
    let status = response.status().as_u16();
    if status == 304 {
        if let Some((_, value)) = held {
            return Ok((200, Ok(value)));
        }
    }
    let tag = response.headers().get("etag").and_then(|t| t.to_str().ok()).map(str::to_string);
    let body = response.body_mut().with_config().limit(MAX_REPLY_BYTES).read_json::<Value>();
    if let (200, Some(tag), Ok(value)) = (status, tag, &body) {
        let mut kept = lock();
        kept.retain(|(at, ..)| at != url);
        if kept.len() >= KEPT {
            kept.pop_front();
        }
        kept.push_back((url.to_string(), tag, value.clone()));
    }
    Ok((status, body))
}

/// The JSON body of a reply that did not go through `get`, under the same ceiling.
pub(crate) fn read_body(response: &mut ureq::http::Response<ureq::Body>) -> Result<Value, ureq::Error> {
    response.body_mut().with_config().limit(MAX_REPLY_BYTES).read_json::<Value>()
}

fn lock() -> std::sync::MutexGuard<'static, VecDeque<(String, String, Value)>> {
    HELD.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::TcpListener;

    /// @covers FEEDCOST-03
    #[test]
    fn an_unchanged_thread_crosses_the_socket_once() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/api/topics/t/messages?limit=20", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let mut asked = Vec::new();
            for answer in [
                "HTTP/1.1 200 OK\r\nETag: \"abc\"\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{\"messages\":[]}",
                "HTTP/1.1 304 Not Modified\r\nETag: \"abc\"\r\nConnection: close\r\n\r\n",
            ] {
                let (mut socket, _) = listener.accept().unwrap();
                let mut read = [0u8; 2048];
                let n = socket.read(&mut read).unwrap();
                asked.push(String::from_utf8_lossy(&read[..n]).to_lowercase());
                socket.write_all(answer.as_bytes()).unwrap();
            }
            asked
        });
        let agent = crate::engine::http(5);
        for _ in 0..2 {
            let (status, body) = super::get(agent.get(&url), &url).unwrap();
            assert_eq!((status, body.unwrap()), (200, serde_json::json!({ "messages": [] })));
        }
        let asked = server.join().unwrap();
        assert!(!asked[0].contains("if-none-match"));
        assert!(asked[1].contains("if-none-match: \"abc\""));
    }
}
