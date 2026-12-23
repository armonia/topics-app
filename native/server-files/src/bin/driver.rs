//! Drives the library from a test: one JSON request per line on stdin, one JSON
//! answer per line on stdout. It is not a server and it listens on nothing.
//!
//! First line: `{"projects":[..],"backups":..,"uploads":..,"appData":..,"mediaDirs":[..]}`.

use std::io::{BufRead, Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::time::Instant;

use base64::Engine;
use serde_json::{json, Value};
use topics_server_files::{exec, handle, invalidate_file_tree, invalidate_status, paths, Body, FileSlice, FormPart, Host, Request};

struct Fixed(Value);

impl Fixed {
    fn path(&self, key: &str) -> PathBuf {
        PathBuf::from(self.0[key].as_str().unwrap_or_default())
    }
    fn list(&self, key: &str) -> Vec<PathBuf> {
        self.0[key].as_array().into_iter().flatten().filter_map(Value::as_str).map(PathBuf::from).collect()
    }
}

impl Host for Fixed {
    fn project_dirs(&self, _fresh: bool) -> Vec<PathBuf> {
        self.list("projects").iter().filter_map(|p| paths::real(p).ok()).collect()
    }
    fn backups_dir(&self) -> PathBuf {
        self.path("backups")
    }
    fn uploads_dir(&self) -> PathBuf {
        self.path("uploads")
    }
    fn app_data_dir(&self) -> PathBuf {
        self.path("appData")
    }
    fn media_dirs(&self) -> Vec<PathBuf> {
        self.list("mediaDirs")
    }
}

fn pairs(value: &Value) -> Vec<(String, String)> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| Some((p[0].as_str()?.to_owned(), p[1].as_str()?.to_owned())))
        .collect()
}

fn request(line: &Value, base64: &base64::engine::GeneralPurpose) -> Request {
    let body = match line["form"].as_array() {
        Some(parts) => Body::Form(
            parts
                .iter()
                .map(|p| FormPart {
                    name: p["name"].as_str().unwrap_or_default().to_owned(),
                    file_name: p["fileName"].as_str().map(str::to_owned),
                    content_type: p["contentType"].as_str().map(str::to_owned),
                    data: base64.decode(p["data"].as_str().unwrap_or_default()).unwrap_or_default(),
                })
                .collect(),
        ),
        None => Body::Bytes(line["body"].as_str().unwrap_or_default().as_bytes().to_vec()),
    };
    Request {
        method: line["method"].as_str().unwrap_or("GET").to_owned(),
        path: line["path"].as_str().unwrap_or("/").to_owned(),
        query: pairs(&line["query"]),
        headers: pairs(&line["headers"]),
        body,
    }
}

fn read(slice: &FileSlice) -> std::io::Result<Vec<u8>> {
    let mut file = std::fs::File::open(&slice.path)?;
    file.seek(SeekFrom::Start(slice.offset))?;
    let mut out = Vec::new();
    file.take(slice.length).read_to_end(&mut out)?;
    Ok(out)
}

fn main() -> std::io::Result<()> {
    let base64 = base64::engine::general_purpose::STANDARD;
    let mut lines = std::io::stdin().lock().lines();
    let Some(first) = lines.next() else { return Ok(()) };
    let host = Fixed(serde_json::from_str(&first?)?);
    let mut out = std::io::stdout().lock();
    for line in lines {
        let parsed: Value = serde_json::from_str(&line?)?;
        // For measurements: forget what is cached about a folder.
        if let Some(dir) = parsed["invalidate"].as_str() {
            invalidate_status(dir.as_ref());
            invalidate_file_tree(dir.as_ref());
            writeln!(out, "null")?;
            out.flush()?;
            continue;
        }
        let asked = request(&parsed, &base64);
        let before = exec::SPAWNED.load(Ordering::Relaxed);
        let started = Instant::now();
        let answer = handle(&host, &asked);
        let micros = started.elapsed().as_micros() as u64;
        let spawned = exec::SPAWNED.load(Ordering::Relaxed) - before;
        let reply = match answer {
            Some(r) => json!({
                "status": r.status,
                "headers": r.headers.iter().map(|(k, v)| json!([k, v])).collect::<Vec<_>>(),
                "body": base64.encode(match &r.file { Some(slice) => read(slice)?, None => r.body }),
                "micros": micros,
                "spawned": spawned,
            }),
            None => Value::Null,
        };
        writeln!(out, "{reply}")?;
        out.flush()?;
    }
    Ok(())
}
