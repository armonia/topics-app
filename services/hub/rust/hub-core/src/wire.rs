//! Un client HTTP/1.0 minimo verso l'upstream (solo 127.0.0.1): niente TLS e niente dipendenze in più.
//! HTTP/1.0 perché il server risponde senza «chunked», e la risposta finisce con la chiusura.
use serde_json::Value;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn split(base: &str) -> Result<(String, String), String> {
    let rest = base.strip_prefix("http://").ok_or("l'upstream è solo http://")?;
    let (hostport, prefix) = rest.split_once('/').map_or((rest, ""), |(h, p)| (h, p));
    Ok((hostport.to_string(), format!("/{}", prefix.trim_end_matches('/')).trim_end_matches('/').to_string()))
}

async fn call(base: &str, method: &str, path: &str, body: Option<&str>, secs: u64) -> Result<(u16, String), String> {
    let (hostport, prefix) = split(base)?;
    let work = async {
        let mut s = tokio::net::TcpStream::connect(&hostport).await.map_err(|e| e.to_string())?;
        let b = body.unwrap_or("");
        let req = format!("{method} {prefix}{path} HTTP/1.0\r\nHost: {hostport}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{b}", b.len());
        s.write_all(req.as_bytes()).await.map_err(|e| e.to_string())?;
        let mut raw = Vec::new();
        s.read_to_end(&mut raw).await.map_err(|e| e.to_string())?;
        let text = String::from_utf8_lossy(&raw).to_string();
        let (head, payload) = text.split_once("\r\n\r\n").ok_or("risposta senza intestazioni")?;
        let status = head.split_whitespace().nth(1).and_then(|c| c.parse().ok()).ok_or("stato illeggibile")?;
        Ok::<_, String>((status, payload.to_string()))
    };
    tokio::time::timeout(Duration::from_secs(secs), work).await.map_err(|_| "upstream: timeout".to_string())?
}

pub async fn get_raw(base: &str, path: &str, secs: u64) -> Result<(u16, String), String> {
    call(base, "GET", path, None, secs).await
}

pub async fn post_raw(base: &str, path: &str, body: &str, secs: u64) -> Result<(u16, String), String> {
    call(base, "POST", path, Some(body), secs).await
}

pub async fn get_json(base: &str, path: &str, secs: u64) -> Result<Value, String> {
    let (status, b) = get_raw(base, path, secs).await?;
    if status != 200 { return Err(format!("upstream: {status}")); }
    serde_json::from_str(&b).map_err(|e| e.to_string())
}
