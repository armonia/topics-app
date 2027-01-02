//! The HTTP side of [`ModelUpstream`]: the real call towards the model API. The
//! login and the address belong to the native agent and arrive as [`ModelLogin`].

use futures_util::future::BoxFuture;

use super::ports::{bytes_type::Bytes, ModelUpstream, UpstreamResponse};

pub trait ModelLogin: Send + Sync + 'static {
    fn messages_url(&self) -> String;
    fn beta_header(&self) -> String;
    fn access_token(&self) -> BoxFuture<'_, Option<String>>;
    fn recover_after_401(&self, stale: String) -> BoxFuture<'_, Option<String>>;
    fn machine_exists(&self, machine_id: &str) -> bool;
}

pub struct HttpUpstream<L> {
    login: L,
    client: reqwest::Client,
}

impl<L> HttpUpstream<L> {
    /// No overall timeout: a streamed answer lasts as long as the model writes.
    pub fn new(login: L) -> Result<Self, String> {
        let client = crate::outbound_client::client_builder().build().map_err(|e| e.to_string())?;
        Ok(Self { login, client })
    }
}

impl<L: ModelLogin> ModelUpstream for HttpUpstream<L> {
    fn messages_url(&self) -> String {
        self.login.messages_url()
    }
    fn beta_header(&self) -> String {
        self.login.beta_header()
    }
    fn access_token(&self) -> BoxFuture<'_, Option<String>> {
        self.login.access_token()
    }
    fn recover_after_401(&self, stale: String) -> BoxFuture<'_, Option<String>> {
        self.login.recover_after_401(stale)
    }
    fn machine_exists(&self, machine_id: &str) -> bool {
        self.login.machine_exists(machine_id)
    }

    fn send(&self, url: String, headers: Vec<(String, String)>, body: Bytes) -> BoxFuture<'_, Result<UpstreamResponse, String>> {
        Box::pin(async move {
            let mut request = self.client.post(url).body(body);
            for (name, value) in headers {
                request = request.header(name, value);
            }
            let response = request.send().await.map_err(|e| e.without_url().to_string())?;
            let status = response.status().as_u16();
            let headers = response.headers().iter().map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned())).collect();
            Ok(UpstreamResponse { status, headers, body: axum::body::Body::from_stream(response.bytes_stream()) })
        })
    }
}
