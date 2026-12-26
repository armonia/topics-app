//! `server/reasoning-translation/{service,translator,apple-adapter,apple-helper-source}.ts`:
//! the reasoning text in the language of the chat.
//!
//! `reasoning_translations` is this module's table.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use topics_server_core::js;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

use super::jsx;
use super::ports::{Sentences, Translator};

pub const OWNED_TABLE: &str = "reasoning_translations";
pub const MIN_DETECT_CHARS: usize = 40;
const MIN_DETECT_CONFIDENCE: f64 = 0.7;
const PAIR_MEMO: Duration = Duration::from_secs(60);

pub const APPLE_HELPER_SOURCE: &str = include_str!("apple_helper.swift");

pub fn hash_sentence(sentence: &str) -> String {
    Sha256::digest(sentence.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

pub trait TranslationStore {
    fn get(&self, source_hash: &str, target: &str) -> Result<Option<String>, String>;
    fn put(&self, source_hash: &str, target: &str, source_language: &str, text: &str) -> Result<(), String>;
}

/// The sentence cache: one row per (sentence, target language).
pub struct SqliteStore<'a> {
    pub db: &'a Connection,
}

impl TranslationStore for SqliteStore<'_> {
    fn get(&self, source_hash: &str, target: &str) -> Result<Option<String>, String> {
        self.db
            .query_row("SELECT translated_text AS text FROM reasoning_translations WHERE source_hash = ? AND target_language = ?", [source_hash, target], |r| r.get::<_, Option<String>>(0))
            .optional()
            .map(Option::flatten)
            .map_err(|e: rusqlite::Error| e.to_string())
    }

    fn put(&self, source_hash: &str, target: &str, source_language: &str, text: &str) -> Result<(), String> {
        self.db
            .execute(
                "INSERT OR REPLACE INTO reasoning_translations (source_hash, target_language, source_language, translated_text, created_at) VALUES (?, ?, ?, ?, ?)",
                params![source_hash, target, source_language, text, js::iso_time(js::now_ms())],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

#[derive(Default)]
pub struct TranslationService {
    pair_memo: HashMap<String, (bool, Instant)>,
}

impl TranslationService {
    /// The language `text` is in when it should be translated to `target`.
    pub fn source_language_to_translate(&mut self, translator: &mut dyn Translator, text: &str, target: &str) -> Option<String> {
        if jsx::len16(jsx::trim(text)) < MIN_DETECT_CHARS || !translator.available() {
            return None;
        }
        let (language, confidence) = translator.detect(text).ok().flatten()?;
        if confidence < MIN_DETECT_CONFIDENCE {
            return None;
        }
        let language = language.split('-').next().unwrap_or_default().to_lowercase();
        if language == "und" || language == target {
            return None;
        }
        let key = format!("{language}>{target}");
        let ready = match self.pair_memo.get(&key) {
            Some((ready, at)) if at.elapsed() < PAIR_MEMO => *ready,
            _ => {
                let ready = translator.pair_ready(&language, target).unwrap_or(false);
                self.pair_memo.insert(key, (ready, Instant::now()));
                ready
            }
        };
        ready.then_some(language)
    }

    /// One sentence through the cache; `Ok(None)` when the adapter fails.
    pub fn translate_sentence(&self, translator: &mut dyn Translator, store: &dyn TranslationStore, source: &str, from: &str, target: &str) -> Result<Option<String>, String> {
        let hash = hash_sentence(source);
        if let Some(cached) = store.get(&hash, target)? {
            return Ok(Some(cached));
        }
        let Ok(text) = translator.translate(source, from, target) else { return Ok(None) };
        let text = jsx::trim(&text).to_string();
        if text.is_empty() || store.put(&hash, target, from, &text).is_err() {
            return Ok(None);
        }
        Ok(Some(text))
    }

    /// A whole settled block, for a row the person opens.
    pub fn translate_text(&mut self, translator: &mut dyn Translator, store: &dyn TranslationStore, sentences: &dyn Sentences, text: &str, target: &str) -> Result<Value, String> {
        let answer = |available: bool, sentences: Vec<Value>| json!({ "available": available, "target": target, "sentences": sentences });
        if !translator.available() {
            return Ok(answer(false, Vec::new()));
        }
        let Some(from) = self.source_language_to_translate(translator, text, target) else { return Ok(answer(true, Vec::new())) };
        let mut out = Vec::new();
        for raw in sentences.split(text) {
            let source = jsx::trim(&raw);
            if !sentences.is_translatable(source) {
                continue;
            }
            if let Some(translated) = self.translate_sentence(translator, store, source, &from, target)? {
                out.push(json!({ "source": source, "text": translated }));
            }
        }
        Ok(answer(true, out))
    }
}

/// Darwin 25 is macOS 26.
const MIN_DARWIN_MAJOR: u32 = 25;
const COMPILE_TIMEOUT: Duration = Duration::from_secs(120);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
pub const IDLE_EXIT: Duration = Duration::from_secs(5 * 60);
const BUILD_RETRY: Duration = Duration::from_secs(10 * 60);

struct Running {
    child: Child,
    stdin: ChildStdin,
    lines: Receiver<String>,
}

/// Apple's on-device translation through a helper speaking NDJSON.
pub struct AppleTranslator {
    cache_dir: PathBuf,
    /// A ready-made helper instead of compiling: tests put a fake here.
    helper_path: Option<PathBuf>,
    helper: Option<Option<PathBuf>>,
    failed_at: Option<Instant>,
    running: Option<Running>,
    next_id: u64,
    request_timeout: Duration,
    last_used: Instant,
}

/// Waits for a child up to `timeout`, killing it past that.
fn finishes_ok(command: &mut Command, timeout: Duration) -> bool {
    let Ok(mut child) = command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() else { return false };
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

fn darwin_major() -> u32 {
    let out = Command::new("uname").arg("-r").output();
    out.ok().and_then(|o| String::from_utf8_lossy(&o.stdout).split('.').next().and_then(|n| n.trim().parse().ok())).unwrap_or(0)
}

impl AppleTranslator {
    pub fn new(cache_dir: &Path, helper_path: Option<PathBuf>) -> Self {
        AppleTranslator { cache_dir: cache_dir.into(), helper_path, helper: None, failed_at: None, running: None, next_id: 1, request_timeout: REQUEST_TIMEOUT, last_used: Instant::now() }
    }

    /// Another helper from the next sentence on: the running one is closed.
    pub fn set_helper(&mut self, helper_path: Option<PathBuf>) {
        self.stop();
        self.helper_path = helper_path;
        self.helper = None;
        self.failed_at = None;
    }

    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }

    /// Stops the helper. The next request starts a new one.
    pub fn stop(&mut self) {
        if let Some(mut running) = self.running.take() {
            let _ = running.child.kill();
            let _ = running.child.wait();
        }
    }

    /// Whoever wires it calls this now and then: the helper holds a model in memory.
    pub fn stop_if_idle(&mut self) {
        if self.last_used.elapsed() >= IDLE_EXIT {
            self.stop();
        }
    }

    fn build(&self) -> Option<PathBuf> {
        if let Some(path) = &self.helper_path {
            return path.exists().then(|| path.clone());
        }
        if !cfg!(target_os = "macos") || darwin_major() < MIN_DARWIN_MAJOR {
            return None;
        }
        // `xcode-select -p` never opens the install dialog that the swiftc shim would.
        if !finishes_ok(Command::new("xcode-select").arg("-p"), Duration::from_secs(5)) {
            return None;
        }
        let hash = hash_sentence(APPLE_HELPER_SOURCE);
        let hash = hash.get(..12)?;
        let dir = self.cache_dir.join("reasoning-translate");
        let binary = dir.join(format!("helper-{hash}"));
        if binary.exists() {
            return Some(binary);
        }
        std::fs::create_dir_all(&dir).ok()?;
        let source = dir.join(format!("helper-{hash}.swift"));
        std::fs::write(&source, APPLE_HELPER_SOURCE).ok()?;
        let partial = dir.join(format!("helper-{hash}.{}.tmp", std::process::id()));
        let built = finishes_ok(Command::new("swiftc").arg("-O").arg(&source).arg("-o").arg(&partial), COMPILE_TIMEOUT);
        if !built || !partial.exists() {
            return None;
        }
        #[cfg(unix)]
        std::fs::set_permissions(&partial, std::os::unix::fs::PermissionsExt::from_mode(0o755)).ok()?;
        std::fs::rename(&partial, &binary).ok()?;
        Some(binary)
    }

    fn ensure_helper(&mut self) -> Option<PathBuf> {
        if let Some(helper) = &self.helper {
            if self.failed_at.is_none_or(|at| at.elapsed() < BUILD_RETRY) {
                return helper.clone();
            }
        }
        let path = self.build();
        self.failed_at = path.is_none().then(Instant::now);
        self.helper = Some(path.clone());
        path
    }

    fn ensure_running(&mut self, path: &Path) -> Result<(), String> {
        if self.running.as_mut().is_some_and(|r| matches!(r.child.try_wait(), Ok(None))) {
            return Ok(());
        }
        self.stop();
        let mut child = Command::new(path).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|_| "translation helper exited".to_string())?;
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else { return Err("translation helper exited".into()) };
        let (send, lines) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if send.send(line).is_err() {
                    break;
                }
            }
        });
        self.running = Some(Running { child, stdin, lines });
        Ok(())
    }

    /// `Ok(None)` when there is no helper on this machine.
    fn request(&mut self, mut payload: Value) -> Result<Option<Value>, String> {
        let Some(path) = self.ensure_helper() else { return Ok(None) };
        self.ensure_running(&path)?;
        let id = self.next_id;
        self.next_id += 1;
        let mut line = serde_json::Map::new();
        line.insert("id".into(), json!(id));
        if let Some(rest) = payload.as_object_mut() {
            line.append(rest);
        }
        self.last_used = Instant::now();
        let deadline = Instant::now() + self.request_timeout;
        let Some(running) = &mut self.running else { return Err("translation helper exited".into()) };
        // A helper already dead fails the write; the closed channel below says it.
        let _ = writeln!(running.stdin, "{}", js::stringify(&Value::Object(line))).and_then(|_| running.stdin.flush());
        let error = loop {
            match running.lines.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                Ok(reply) => match serde_json::from_str::<Value>(&reply) {
                    Ok(reply) if reply["id"].as_u64() == Some(id) => return Ok(Some(reply)),
                    _ => continue,
                },
                Err(RecvTimeoutError::Timeout) => break "translation helper timed out",
                Err(RecvTimeoutError::Disconnected) => break "translation helper exited",
            }
        };
        self.stop();
        Err(error.into())
    }
}

impl Drop for AppleTranslator {
    fn drop(&mut self) {
        self.stop();
    }
}

impl Translator for AppleTranslator {
    fn available(&mut self) -> bool {
        self.ensure_helper().is_some()
    }

    fn detect(&mut self, text: &str) -> Result<Option<(String, f64)>, String> {
        let reply = self.request(json!({ "op": "detect", "text": text }))?;
        Ok(reply.and_then(|r| r["lang"].as_str().map(|l| (l.to_string(), r["confidence"].as_f64().unwrap_or(0.0)))))
    }

    fn pair_ready(&mut self, from: &str, to: &str) -> Result<bool, String> {
        Ok(self.request(json!({ "op": "status", "from": from, "to": to }))?.is_some_and(|r| r["status"] == "installed"))
    }

    fn translate(&mut self, text: &str, from: &str, to: &str) -> Result<String, String> {
        let reply = self.request(json!({ "op": "translate", "text": text, "from": from, "to": to }))?.unwrap_or(Value::Null);
        match reply["text"].as_str() {
            Some(text) => Ok(text.to_string()),
            None if reply["error"].is_null() => Err("translation failed".into()),
            None => Err(jsx::string(&reply["error"])),
        }
    }
}

#[cfg(test)]
mod helper_source_tests {
    use super::APPLE_HELPER_SOURCE;

    /// The Swift helper is Bun's, to the byte: a fix made there (it ends with the server that
    /// started it, #5455) cannot stay behind here. macOS is needed to run it, not to compare it.
    #[test]
    fn the_translation_helper_is_the_one_bun_ships() {
        let bun = include_str!("../../../../server/reasoning-translation/apple-helper-source.ts").replace("\r\n", "\n");
        let source = bun.split_once("String.raw`").and_then(|(_, rest)| rest.rsplit_once("`;")).map(|(swift, _)| swift).unwrap();
        assert_eq!(APPLE_HELPER_SOURCE.replace("\r\n", "\n"), source);
        assert!(APPLE_HELPER_SOURCE.contains("parentGone.setEventHandler { _exit(0) }"), "the helper watches its parent");
    }
}
