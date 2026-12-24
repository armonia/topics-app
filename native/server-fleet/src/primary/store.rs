//! Where the lease lives (`primary-lease-store.ts`): one JSON object in an
//! S3-compatible bucket, only ever written with a conditional request.

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use bytes::Bytes;
use hmac::{Hmac, Mac};
use http_body_util::{BodyExt, Full};
use hyper_rustls::HttpsConnector;
use hyper_util::client::legacy::{connect::HttpConnector, Client};
use hyper_util::rt::TokioExecutor;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use topics_server_core::js;

use super::fsx;
use crate::ports::primary::Secrets;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum LeaseState {
    #[serde(rename = "fatto")]
    Done,
    #[serde(rename = "in_corso")]
    InProgress,
    #[serde(rename = "dimesso")]
    Resigned,
}

impl LeaseState {
    pub fn as_str(self) -> &'static str {
        match self {
            LeaseState::Done => "fatto",
            LeaseState::InProgress => "in_corso",
            LeaseState::Resigned => "dimesso",
        }
    }
}

/// Field order is the order on the store.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaseObject {
    pub epoch: i64,
    pub machine_id: String,
    pub state: LeaseState,
    /// Bumped on every write, so an ETag never stays still under a live holder.
    pub seq: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nonce: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_nonce: Option<String>,
}

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `None` for a body that is not a lease: a failed read, never a free lease.
pub fn parse_lease_object(text: &str) -> Option<LeaseObject> {
    let raw: Value = serde_json::from_str(text).ok()?;
    let o = raw.as_object()?;
    let count = |key: &str| o.get(key).and_then(fsx::integer).filter(|n| (0..=MAX_SAFE_INTEGER).contains(n));
    let machine_id = o.get("machineId")?.as_str().filter(|m| !m.is_empty() && utf16_len(m) <= 128)?;
    let state = match o.get("state")?.as_str()? {
        "fatto" => LeaseState::Done,
        "in_corso" => LeaseState::InProgress,
        "dimesso" => LeaseState::Resigned,
        _ => return None,
    };
    for field in ["from", "nonce", "fromNonce"] {
        if o.get(field).is_some_and(|v| v.as_str().is_none_or(|s| utf16_len(s) > 128)) {
            return None;
        }
    }
    let optional = |key: &str| o.get(key).and_then(Value::as_str).map(str::to_string);
    Some(LeaseObject {
        epoch: count("epoch")?,
        machine_id: machine_id.to_string(),
        state,
        seq: count("seq")?,
        from: optional("from"),
        nonce: optional("nonce"),
        from_nonce: optional("fromNonce"),
    })
}

/// The object as written on the store.
pub fn lease_body(lease: &LeaseObject) -> String {
    serde_json::to_value(lease).map(|v| js::stringify(&v)).unwrap_or_default()
}

pub const LEASE_ENDPOINT_ENV: &str = "TOPICS_PRIMARY_LEASE_ENDPOINT";
pub const LEASE_BUCKET_ENV: &str = "TOPICS_PRIMARY_LEASE_BUCKET";
pub const LEASE_KEY_ENV: &str = "TOPICS_PRIMARY_LEASE_KEY";
pub const LEASE_REGION_ENV: &str = "TOPICS_PRIMARY_LEASE_REGION";
pub const LEASE_CREDENTIALS_SECRET_ENV: &str = "TOPICS_PRIMARY_LEASE_CREDENTIALS_SECRET";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaseSettings {
    pub endpoint: String,
    pub bucket: String,
    pub key: String,
    pub region: String,
    pub credentials_secret: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum LeaseConfig {
    Off,
    On(LeaseSettings),
    Broken(Vec<String>),
}

pub type Env = HashMap<String, String>;

pub fn process_env() -> Env {
    std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect()
}

pub fn lease_config_from_env(env: &Env) -> LeaseConfig {
    let read = |name: &str| env.get(name).map(|v| v.trim()).filter(|v| !v.is_empty()).map(str::to_string);
    let (endpoint, bucket, secret) = (read(LEASE_ENDPOINT_ENV), read(LEASE_BUCKET_ENV), read(LEASE_CREDENTIALS_SECRET_ENV));
    let (key, region) = (read(LEASE_KEY_ENV), read(LEASE_REGION_ENV));
    if endpoint.is_none() && bucket.is_none() && secret.is_none() && key.is_none() && region.is_none() {
        return LeaseConfig::Off;
    }
    let mut missing: Vec<String> = [(&endpoint, LEASE_ENDPOINT_ENV), (&bucket, LEASE_BUCKET_ENV), (&secret, LEASE_CREDENTIALS_SECRET_ENV)]
        .into_iter()
        .filter(|(value, _)| value.is_none())
        .map(|(_, name)| name.to_string())
        .collect();
    if endpoint.as_deref().is_some_and(|e| !e.starts_with("https://")) {
        missing.push(format!("{LEASE_ENDPOINT_ENV} (https only)"));
    }
    match (endpoint, bucket, secret) {
        (Some(endpoint), Some(bucket), Some(credentials_secret)) if missing.is_empty() => LeaseConfig::On(LeaseSettings {
            endpoint: endpoint.trim_end_matches('/').to_string(),
            bucket,
            key: key.unwrap_or_else(|| "primary-lease.json".into()),
            region: region.unwrap_or_else(|| "auto".into()),
            credentials_secret,
        }),
        _ => LeaseConfig::Broken(missing),
    }
}

/// `leaseRefusal`: a switch or reclaim would move the primary around the lease.
pub fn lease_refusal(env: &Env) -> Option<(&'static str, &'static str)> {
    (lease_config_from_env(env) != LeaseConfig::Off).then_some((
        "lease_on",
        "the primary lease is configured: this command would move the primary around it. Stop the service here, then run `bun run primary claim` on the other machine",
    ))
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3Credentials {
    pub access_key_id: String,
    pub secret_access_key: String,
}

pub fn parse_credentials(value: Option<&str>) -> Option<S3Credentials> {
    let credentials: S3Credentials = serde_json::from_str(value?).ok()?;
    (!credentials.access_key_id.is_empty() && !credentials.secret_access_key.is_empty()).then_some(credentials)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn sha256_hex(data: &[u8]) -> String {
    hex(&Sha256::digest(data))
}

fn keyed_hash(key: &[u8], data: &str) -> Vec<u8> {
    // HMAC takes a key of any length: the error cannot happen.
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(key) else { return Vec::new() };
    mac.update(data.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

/// RFC 3986 encoding of one path segment, as SigV4 wants it.
pub fn encode_segment(segment: &str) -> String {
    segment.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

/// `decodeURIComponent`: `None` where it would throw.
pub fn decode_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let pair = bytes.get(i + 1..i + 3).filter(|p| p.iter().all(u8::is_ascii_hexdigit))?;
            out.push(u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// `signS3Request` (AWS Signature Version 4): the headers to send, all signed.
pub fn sign_s3_request(
    method: &str,
    url: &str,
    headers: &[(String, String)],
    body: &str,
    credentials: &S3Credentials,
    region: &str,
    now_ms: i64,
) -> Option<BTreeMap<String, String>> {
    let url = url::Url::parse(url).ok()?;
    let iso = js::iso_time(now_ms);
    let signed_at = format!("{}Z", iso.get(..19)?.replace(['-', ':'], ""));
    let day = signed_at.get(..8)?.to_string();
    let payload_hash = sha256_hex(body.as_bytes());
    let mut all: BTreeMap<String, String> = headers.iter().map(|(k, v)| (k.to_lowercase(), v.trim().to_string())).collect();
    let host = url.host_str()?;
    all.insert("host".into(), url.port().map_or_else(|| host.to_string(), |p| format!("{host}:{p}")));
    all.insert("x-amz-date".into(), signed_at.clone());
    all.insert("x-amz-content-sha256".into(), payload_hash.clone());
    let canonical_headers: String = all.iter().map(|(n, v)| format!("{n}:{v}\n")).collect();
    let signed_headers = all.keys().cloned().collect::<Vec<_>>().join(";");
    let path = url.path().split('/').map(|s| decode_component(s).map(|d| encode_segment(&d))).collect::<Option<Vec<_>>>()?.join("/");
    let mut query: Vec<(String, String)> = url.query_pairs().map(|(k, v)| (encode_segment(&k), encode_segment(&v))).collect();
    query.sort_by(|a, b| a.0.cmp(&b.0));
    let query = query.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&");
    let canonical = [method, &path, &query, &canonical_headers, &signed_headers, &payload_hash].join("\n");
    let scope = format!("{day}/{region}/s3/aws4_request");
    let to_sign = ["AWS4-HMAC-SHA256", &signed_at, &scope, &sha256_hex(canonical.as_bytes())].join("\n");
    let mut key = keyed_hash(format!("AWS4{}", credentials.secret_access_key).as_bytes(), &day);
    for part in [region, "s3", "aws4_request"] {
        key = keyed_hash(&key, part);
    }
    let signature = hex(&keyed_hash(&key, &to_sign));
    all.remove("host");
    all.insert(
        "authorization".into(),
        format!("AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}", credentials.access_key_id),
    );
    Some(all)
}

#[derive(Debug, Clone, PartialEq)]
pub enum LeaseRead {
    Found { etag: String, lease: LeaseObject },
    Missing,
}

#[derive(Debug, Clone, PartialEq)]
pub enum LeaseWrite {
    Written { etag: String },
    Conflict,
}

#[derive(Debug, Clone, PartialEq)]
pub enum WriteCondition {
    IfMatch(String),
    IfNoneMatch,
}

pub type StoreFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>;

/// Every call may fail (network, 5xx); the caller bounds it in time and counts it.
pub trait LeaseStore: Send + Sync {
    fn read(&self) -> StoreFuture<'_, LeaseRead>;
    fn write<'a>(&'a self, lease: &'a LeaseObject, condition: WriteCondition) -> StoreFuture<'a, LeaseWrite>;
}

/// The lease object on an S3-compatible bucket, path-style addressing.
pub struct S3LeaseStore {
    settings: LeaseSettings,
    url: String,
    secrets: Arc<dyn Secrets>,
    client: Client<HttpsConnector<HttpConnector>, Full<Bytes>>,
}

struct Answer {
    status: u16,
    etag: Option<String>,
    body: Bytes,
}

impl S3LeaseStore {
    pub fn new(settings: LeaseSettings, secrets: Arc<dyn Secrets>) -> Result<Self, String> {
        // `http` is reachable only by a test: the settings refuse it.
        // `ring`, as the front uses: the other provider needs a C toolchain per target.
        #[allow(deprecated)]
        let builder = hyper_rustls::HttpsConnectorBuilder::new()
            .with_provider_and_webpki_roots(rustls::crypto::ring::default_provider())
            .map_err(|e| e.to_string())?;
        let client = Client::builder(TokioExecutor::new()).build(builder.https_or_http().enable_http1().build());
        let key = settings.key.split('/').map(encode_segment).collect::<Vec<_>>().join("/");
        let url = format!("{}/{}/{key}", settings.endpoint, encode_segment(&settings.bucket));
        Ok(Self { settings, url, secrets, client })
    }

    async fn signed(&self, method: &str, headers: Vec<(String, String)>, body: String) -> Result<Answer, String> {
        // A secret store can block (a keychain asks a process): off the async threads.
        let (secrets, name) = (self.secrets.clone(), self.settings.credentials_secret.clone());
        let secret = tokio::task::spawn_blocking(move || secrets.read(&name)).await.map_err(|e| e.to_string())?;
        let credentials = parse_credentials(secret.as_deref())
            .ok_or_else(|| format!("the secret named in {LEASE_CREDENTIALS_SECRET_ENV} is missing or unreadable"))?;
        let sent = sign_s3_request(method, &self.url, &headers, &body, &credentials, &self.settings.region, js::now_ms())
            .ok_or("the lease URL cannot be signed")?;
        let mut request = hyper::Request::builder().method(method).uri(&self.url);
        for (name, value) in &sent {
            request = request.header(name, value);
        }
        let body = if method == "PUT" { Bytes::from(body) } else { Bytes::new() };
        let request = request.body(Full::new(body)).map_err(|e| e.to_string())?;
        let response = self.client.request(request).await.map_err(|e| e.to_string())?;
        let status = response.status().as_u16();
        let etag = response.headers().get("etag").and_then(|v| v.to_str().ok()).map(str::to_string).filter(|e| !e.is_empty());
        let body = response.into_body().collect().await.map_err(|e| e.to_string())?.to_bytes();
        Ok(Answer { status, etag, body })
    }
}

impl LeaseStore for S3LeaseStore {
    fn read(&self) -> StoreFuture<'_, LeaseRead> {
        Box::pin(async move {
            let res = self.signed("GET", Vec::new(), String::new()).await?;
            if res.status == 404 {
                return Ok(LeaseRead::Missing);
            }
            if !(200..300).contains(&res.status) {
                return Err(format!("lease read answered {}", res.status));
            }
            match (res.etag, parse_lease_object(&String::from_utf8_lossy(&res.body))) {
                (Some(etag), Some(lease)) => Ok(LeaseRead::Found { etag, lease }),
                _ => Err("lease read answered without an ETag or with an unreadable object".into()),
            }
        })
    }

    fn write<'a>(&'a self, lease: &'a LeaseObject, condition: WriteCondition) -> StoreFuture<'a, LeaseWrite> {
        Box::pin(async move {
            let mut headers = vec![("content-type".to_string(), "application/json".to_string())];
            headers.push(match condition {
                WriteCondition::IfMatch(etag) => ("if-match".into(), etag),
                WriteCondition::IfNoneMatch => ("if-none-match".into(), "*".into()),
            });
            let res = self.signed("PUT", headers, lease_body(lease)).await?;
            // 412: the ETag moved. 409: the loser of two conditional writes in flight together.
            if res.status == 412 || res.status == 409 {
                return Ok(LeaseWrite::Conflict);
            }
            if !(200..300).contains(&res.status) {
                return Err(format!("lease write answered {}", res.status));
            }
            res.etag.map(|etag| LeaseWrite::Written { etag }).ok_or_else(|| "lease write answered without an ETag".into())
        })
    }
}

/// An object of the store as a JSON value, for a status or a log.
pub fn lease_value(lease: &LeaseObject) -> Value {
    serde_json::to_value(lease).unwrap_or_else(|_| Value::Object(Map::new()))
}
