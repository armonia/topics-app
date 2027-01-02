//! One HTTP request to a voice provider, behind a trait so that no test reaches one.

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use topics_server_people::solo::reqwest;

pub type Boxed<T> = Pin<Box<dyn Future<Output = T> + Send>>;

#[derive(Debug, Clone)]
pub struct HttpRequest {
    pub post: bool,
    pub url: String,
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
    pub timeout: Duration,
}

impl HttpRequest {
    pub fn get(url: &str, timeout_ms: u64) -> Self {
        Self { post: false, url: url.into(), headers: Vec::new(), body: Vec::new(), timeout: Duration::from_millis(timeout_ms) }
    }
    pub fn post(url: impl Into<String>, body: Vec<u8>, timeout_ms: u64) -> Self {
        Self { post: true, url: url.into(), headers: Vec::new(), body, timeout: Duration::from_millis(timeout_ms) }
    }
    pub fn header(mut self, name: &'static str, value: impl Into<String>) -> Self {
        self.headers.push((name, value.into()));
        self
    }
}

#[derive(Debug, Clone, Default)]
pub struct HttpAnswer {
    pub status: u16,
    pub body: Vec<u8>,
}

impl HttpAnswer {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
    pub fn json(&self) -> Option<serde_json::Value> {
        serde_json::from_slice(&self.body).ok()
    }
}

pub trait Http: Send + Sync {
    fn send(&self, request: HttpRequest) -> Boxed<Result<HttpAnswer, String>>;
}

pub struct Net(reqwest::Client);

impl Default for Net {
    fn default() -> Self {
        Self(crate::outbound_client::client())
    }
}

impl Http for Net {
    fn send(&self, request: HttpRequest) -> Boxed<Result<HttpAnswer, String>> {
        let method = if request.post { reqwest::Method::POST } else { reqwest::Method::GET };
        let mut builder = self.0.request(method, &request.url).timeout(request.timeout);
        for (name, value) in &request.headers {
            builder = builder.header(*name, value);
        }
        if request.post {
            builder = builder.body(request.body);
        }
        Box::pin(async move {
            let response = builder.send().await.map_err(|e| e.without_url().to_string())?;
            let status = response.status().as_u16();
            let body = response.bytes().await.map_err(|e| e.without_url().to_string())?.to_vec();
            Ok(HttpAnswer { status, body })
        })
    }
}

pub struct FilePart<'a> {
    pub name: &'a str,
    pub filename: &'a str,
    pub mime: &'a str,
    pub bytes: &'a [u8],
}

/// A `multipart/form-data` body and its content type. Text fields and the file
/// leave in the order given.
pub fn multipart(before: &[(&str, &str)], file: FilePart<'_>, after: &[(&str, &str)]) -> (String, Vec<u8>) {
    // the boundary must not occur in the audio: grow it until it does not
    let mut boundary = String::from("----topics-voice-7f3a9c");
    while file.bytes.windows(boundary.len()).any(|w| w == boundary.as_bytes()) {
        boundary.push('x');
    }
    // as `FormData` escapes a name inside quotes
    let quoted = |s: &str| s.replace('"', "%22").replace('\r', "%0D").replace('\n', "%0A");
    let mut body = Vec::with_capacity(file.bytes.len() + 1024);
    let text = |body: &mut Vec<u8>, fields: &[(&str, &str)]| {
        for (name, value) in fields {
            body.extend(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{}\"\r\n\r\n{value}\r\n", quoted(name)).bytes());
        }
    };
    text(&mut body, before);
    let mime: String = file.mime.chars().filter(|c| !c.is_control()).collect();
    body.extend(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"{}\"; filename=\"{}\"\r\nContent-Type: {mime}\r\n\r\n",
            quoted(file.name),
            quoted(file.filename)
        )
        .bytes(),
    );
    body.extend_from_slice(file.bytes);
    body.extend(b"\r\n");
    text(&mut body, after);
    body.extend(format!("--{boundary}--\r\n").bytes());
    (format!("multipart/form-data; boundary={boundary}"), body)
}
