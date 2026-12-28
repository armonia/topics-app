//! `server/lib/stt.ts` and `stt-realtime-token.ts`: the chain of transcription
//! engines, the check of their keys, the token for live dictation. The messages
//! stay as Bun writes them: the client shows them.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use topics_server_core::js::now_ms;
use topics_server_voice_call::js::{self, trim};

use super::http::{multipart, FilePart, Http, HttpAnswer, HttpRequest};
use super::lock;

pub const MAX_STT_BYTES: usize = 25 * 1024 * 1024;
const CLOUD_TIMEOUT_MS: u64 = 60_000;
const FFMPEG_TIMEOUT_MS: u64 = 30_000;
const WHISPER_TIMEOUT_MS: u64 = 180_000;
const PROBE_TIMEOUT_MS: u64 = 5_000;
const VERDICT_TTL: Duration = Duration::from_secs(600);
const UNKNOWN_TTL: Duration = Duration::from_secs(60);

pub const AUTO_ORDER: [&str; 5] = ["elevenlabs", "openai", "deepgram", "groq", "local"];

const DEFAULT_PROMPT: &str = "Technical dictation inside a developer tool for terminal AI coding agents. \
Expect software vocabulary: git, commit, rebase, branch, merge, pull request, TypeScript, React, Rust, Tauri, \
npm, bun, Docker, API, endpoint, webhook, WebSocket, prompt, token, Claude, Codex.";

pub type EnvMap = HashMap<String, String>;

#[derive(Clone)]
struct Verdict {
    ok: bool,
    reason: Option<String>,
    at: Instant,
}

#[derive(Default)]
pub struct KeyVerdicts(Arc<Mutex<HashMap<String, Verdict>>>);

pub struct Audio {
    pub bytes: Vec<u8>,
    pub filename: String,
    pub mime: String,
}

#[derive(Debug, Clone)]
pub struct Status {
    pub id: &'static str,
    pub available: bool,
    pub model: String,
    pub reason: Option<String>,
}

impl Status {
    fn to_json(&self) -> Value {
        let mut out = json!({ "id": self.id, "available": self.available, "model": self.model });
        if let Some(reason) = &self.reason {
            out["reason"] = json!(reason);
        }
        out
    }
}

/// `503` when nothing was tried, `500` when every engine failed.
#[derive(Debug)]
pub struct SttError {
    pub message: String,
    pub tried: usize,
}

fn key_env(id: &str) -> &'static str {
    match id {
        "elevenlabs" => "ELEVENLABS_API_KEY",
        "openai" => "OPENAI_API_KEY",
        "deepgram" => "DEEPGRAM_API_KEY",
        "groq" => "GROQ_API_KEY",
        _ => "",
    }
}

fn get<'a>(env: &'a EnvMap, name: &str) -> &'a str {
    env.get(name).map(|v| trim(v)).unwrap_or_default()
}

fn model_for(id: &str, env: &EnvMap) -> String {
    let own = get(env, &format!("STT_MODEL_{}", id.to_uppercase()));
    if !own.is_empty() {
        return own.to_string();
    }
    match id {
        "elevenlabs" => "scribe_v2",
        "openai" => "gpt-transcribe",
        "deepgram" => "nova-3",
        "groq" => "whisper-large-v3-turbo",
        _ => "auto",
    }
    .to_string()
}

pub fn language_hint(env: &EnvMap) -> Option<String> {
    let raw = get(env, "STT_LANGUAGE").to_lowercase();
    (!raw.is_empty() && raw != "auto").then_some(raw)
}

fn rejected(status: u16) -> String {
    format!("chiave rifiutata dal servizio (HTTP {status}): rinnovala, oppure togli la variabile")
}

/// Never the key itself in the cache.
fn slot(id: &str, key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    let head: String = chars.iter().take(4).collect();
    let tail: String = chars[chars.len().saturating_sub(4)..].iter().collect();
    format!("{id}:{}:{head}:{tail}", chars.len())
}

impl KeyVerdicts {
    fn fresh(&self, id: &str, key: &str) -> Option<Verdict> {
        let v = lock(&self.0).get(&slot(id, key)).cloned()?;
        let ttl = if v.ok && v.reason.is_some() { UNKNOWN_TTL } else { VERDICT_TTL };
        (v.at.elapsed() < ttl).then_some(v)
    }

    fn set(&self, id: &str, key: &str, ok: bool, reason: Option<String>) {
        lock(&self.0).insert(slot(id, key), Verdict { ok, reason, at: Instant::now() });
    }

    fn mark_rejected(&self, id: &str, env: &EnvMap, status: u16) {
        let key = get(env, key_env(id));
        if !key.is_empty() {
            self.set(id, key, false, Some(rejected(status)));
        }
    }

    /// Probes every configured cloud key with no fresh verdict, in parallel.
    pub async fn verify(&self, env: &EnvMap, http: &Arc<dyn Http>) {
        let mut jobs = Vec::new();
        for id in ["elevenlabs", "openai", "deepgram", "groq"] {
            let key = get(env, key_env(id)).to_string();
            if key.is_empty() || self.fresh(id, &key).is_some() {
                continue;
            }
            let request = match id {
                "elevenlabs" => HttpRequest::get("https://api.elevenlabs.io/v1/user", PROBE_TIMEOUT_MS).header("xi-api-key", &key),
                "openai" => HttpRequest::get("https://api.openai.com/v1/models", PROBE_TIMEOUT_MS).header("authorization", format!("Bearer {key}")),
                "deepgram" => HttpRequest::get("https://api.deepgram.com/v1/projects", PROBE_TIMEOUT_MS).header("authorization", format!("Token {key}")),
                _ => HttpRequest::get("https://api.groq.com/openai/v1/models", PROBE_TIMEOUT_MS).header("authorization", format!("Bearer {key}")),
            };
            jobs.push((id, key, tokio::spawn(http.send(request))));
        }
        for (id, key, job) in jobs {
            let answer = job.await.unwrap_or_else(|e| Err(e.to_string()));
            let (ok, reason) = match answer {
                Ok(r) if r.status == 401 || r.status == 403 => (false, Some(rejected(r.status))),
                Ok(r) if r.ok() => (true, None),
                // unknown keeps the engine, with a short cache
                Ok(r) => (true, Some(format!("probe HTTP {}", r.status))),
                Err(e) => (true, Some(format!("probe: {e}"))),
            };
            if !ok {
                eprintln!("[stt] {id}: {}", reason.as_deref().unwrap_or(""));
            }
            self.set(id, &key, ok, reason);
        }
    }
}

// ── Local whisper.cpp.

pub struct LocalConfig {
    pub(super) whisper: Option<PathBuf>,
    pub(super) ffmpeg: Option<PathBuf>,
    pub(super) model: Option<PathBuf>,
    pub(super) language: Option<String>,
}

const BIN_DIRS: [&str; 4] = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/opt/local/bin"];

fn find_binary(names: &[&str], explicit: &str, env: &EnvMap) -> Option<PathBuf> {
    if !explicit.is_empty() {
        return Path::new(explicit).exists().then(|| explicit.into());
    }
    let path: Vec<PathBuf> = env.get("PATH").map(|p| std::env::split_paths(p).filter(|d| !d.as_os_str().is_empty()).collect()).unwrap_or_default();
    // `Bun.which` over the PATH and the usual folders, name by name; then the PATH again
    for name in names {
        for dir in path.iter().cloned().chain(BIN_DIRS.iter().map(PathBuf::from)) {
            let full = dir.join(name);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    None
}

fn find_model(env: &EnvMap) -> Option<PathBuf> {
    let explicit = get(env, "WHISPER_MODEL_PATH");
    if !explicit.is_empty() {
        return Path::new(explicit).exists().then(|| explicit.into());
    }
    let home = env.get("HOME").map(String::as_str).unwrap_or_default();
    let mut dirs: Vec<PathBuf> = Vec::new();
    let named = get(env, "WHISPER_MODEL_DIR");
    if !named.is_empty() {
        dirs.push(named.into());
    }
    if !home.is_empty() {
        for under in ["whisper-models", ".cache/whisper", ".cache/whisper.cpp"] {
            dirs.push(Path::new(home).join(under));
        }
    }
    dirs.push("/opt/homebrew/share/whisper-cpp".into());
    dirs.push("/usr/local/share/whisper-cpp".into());
    const NAMES: [&str; 7] = [
        "ggml-large-v3-turbo.bin",
        "ggml-large-v3.bin",
        "ggml-large-v2.bin",
        "ggml-large.bin",
        "ggml-medium.bin",
        "ggml-small.bin",
        "ggml-base.bin",
    ];
    NAMES.iter().flat_map(|name| dirs.iter().map(move |dir| dir.join(name))).find(|p| p.exists())
}

pub fn local_config(env: &EnvMap) -> LocalConfig {
    LocalConfig {
        whisper: find_binary(&["whisper-cli", "whisper-cpp", "main"], get(env, "WHISPER_CLI_PATH"), env),
        ffmpeg: find_binary(&["ffmpeg"], get(env, "FFMPEG_PATH"), env),
        model: find_model(env),
        language: language_hint(env),
    }
}

fn file_name(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

fn status(id: &'static str, env: &EnvMap, keys: &KeyVerdicts) -> Status {
    if id == "local" {
        let cfg = local_config(env);
        let mut missing = Vec::new();
        if cfg.whisper.is_none() {
            missing.push("whisper-cli");
        }
        if cfg.ffmpeg.is_none() {
            missing.push("ffmpeg");
        }
        if cfg.model.is_none() {
            missing.push("un modello ggml-*.bin");
        }
        return match cfg.model {
            Some(model) if missing.is_empty() => Status { id, available: true, model: format!("whisper.cpp {}", file_name(&model)), reason: None },
            _ => Status { id, available: false, model: "whisper.cpp".into(), reason: Some(format!("manca {}", missing.join(" + "))) },
        };
    }
    let model = model_for(id, env);
    let key = get(env, key_env(id));
    if key.is_empty() {
        return Status { id, available: false, model, reason: Some(format!("{} non configurata", key_env(id))) };
    }
    match keys.fresh(id, key) {
        Some(v) if !v.ok => Status { id, available: false, model, reason: v.reason },
        _ => Status { id, available: true, model, reason: None },
    }
}

/// The engines that will be tried, in order, and all of them.
pub fn chain(env: &EnvMap, keys: &KeyVerdicts) -> (Vec<Status>, Vec<Status>) {
    let all: Vec<Status> = AUTO_ORDER.iter().map(|id| status(id, env, keys)).collect();
    let raw = get(env, "STT_PROVIDER").to_lowercase();
    let chain = if raw.is_empty() || raw == "auto" {
        all.iter().filter(|p| p.available).cloned().collect()
    } else {
        raw.split(',').filter_map(|w| all.iter().find(|p| p.id == w.trim())).filter(|p| p.available).cloned().collect()
    };
    (chain, all)
}

fn realtime_reason(env: &EnvMap, keys: &KeyVerdicts) -> Option<String> {
    let (chain, _) = chain(env, keys);
    match chain.first() {
        None => Some("no transcription engine available".into()),
        Some(head) if head.id != "elevenlabs" => Some(format!("only ElevenLabs transcribes live, here {} does", head.id)),
        Some(_) => None,
    }
}

pub async fn capabilities(env: &EnvMap, keys: &KeyVerdicts, http: &Arc<dyn Http>) -> Value {
    keys.verify(env, http).await;
    let (chain, all) = chain(env, keys);
    let head = chain.first();
    json!({
        "available": head.is_some(),
        "provider": head.map(|h| h.id),
        "model": head.map(|h| h.model.clone()),
        "providers": all.iter().map(Status::to_json).collect::<Vec<_>>(),
        "language": language_hint(env),
        "realtime": realtime_reason(env, keys).is_none(),
    })
}

/// `(status, message)` on refusal.
pub async fn realtime_token(env: &EnvMap, keys: &KeyVerdicts, http: &Arc<dyn Http>) -> Result<Value, (u16, String)> {
    keys.verify(env, http).await;
    if let Some(reason) = realtime_reason(env, keys) {
        return Err((503, reason));
    }
    let request = HttpRequest::post("https://api.elevenlabs.io/v1/single-use-token/realtime_scribe", Vec::new(), 10_000)
        .header("xi-api-key", get(env, "ELEVENLABS_API_KEY"));
    let answer = http.send(request).await.map_err(|e| (502, format!("ElevenLabs unreachable: {e}")))?;
    if answer.status == 401 || answer.status == 403 {
        keys.mark_rejected("elevenlabs", env, answer.status);
        return Err((503, rejected(answer.status)));
    }
    if !answer.ok() {
        return Err((502, format!("realtime token refused (HTTP {})", answer.status)));
    }
    let token = answer.json().and_then(|v| v["token"].as_str().filter(|t| !t.is_empty()).map(str::to_string));
    let Some(token) = token else { return Err((502, "ElevenLabs answered with no token".into())) };
    Ok(json!({ "token": token, "model": "scribe_v2_realtime", "sampleRate": 16000, "audioFormat": "pcm_16000", "language": language_hint(env) }))
}

// ── Silence.

const SILENCE: [&str; 18] = [
    "sottotitoli e revisione a cura di qtss",
    "sottotitoli creati dalla comunita amara org",
    "sottotitoli e revisione a cura di sottotitoli e revisione a cura di qtss",
    "sottotitoli di amara org",
    "grazie per aver guardato il video",
    "grazie per lattenzione",
    "thanks for watching",
    "thank you for watching",
    "thank you",
    "you",
    "bye",
    "subtitles by the amara org community",
    "subtitles by amara org",
    "untertitel der amara org community",
    "untertitelung aufgrund der amara org community",
    "sous titres realises par la communaute damara org",
    "subtitulos realizados por la comunidad de amara org",
    "amara org",
];

/// NFD without the accents, for the Latin letters these sentences can carry.
fn unaccent(c: char) -> Option<char> {
    Some(match c {
        '\u{300}'..='\u{36f}' => return None,
        'à'..='å' => 'a',
        'ç' => 'c',
        'è'..='ë' => 'e',
        'ì'..='ï' => 'i',
        'ñ' => 'n',
        'ò'..='ö' => 'o',
        'ù'..='ü' => 'u',
        'ý' | 'ÿ' => 'y',
        other => other,
    })
}

pub fn is_silence_artifact(text: &str) -> bool {
    let flat: String = text.to_lowercase().chars().filter_map(unaccent).map(|c| if c.is_ascii_alphanumeric() { c } else { ' ' }).collect();
    let words: Vec<&str> = flat.split_whitespace().collect();
    let norm = words.join(" ");
    norm.is_empty()
        || SILENCE.contains(&norm.as_str())
        || (words.len() >= 3 && words.iter().all(|w| *w == words[0]) && SILENCE.contains(&words[0]))
}

// ── Engines.

struct Heard {
    transcript: String,
    language: Option<String>,
    model: String,
}

fn extension(audio: &Audio) -> String {
    match audio.filename.rsplit_once('.') {
        Some((_, ext)) => ext.to_string(),
        None => "webm".into(),
    }
}

fn read_error(answer: &HttpAnswer) -> String {
    let body = String::from_utf8_lossy(&answer.body);
    let body = js::slice_units(&body, 400);
    format!("HTTP {}{}{body}", answer.status, if body.is_empty() { "" } else { ": " })
}

fn form(audio: &Audio, before: &[(&str, &str)], after: &[(&str, &str)]) -> (String, Vec<u8>) {
    multipart(before, FilePart { name: "file", filename: &audio.filename, mime: &audio.mime, bytes: &audio.bytes }, after)
}

fn upload(url: impl Into<String>, (content_type, body): (String, Vec<u8>)) -> HttpRequest {
    HttpRequest::post(url, body, CLOUD_TIMEOUT_MS).header("content-type", content_type)
}

fn text_of(v: &Value) -> Option<String> {
    v.as_str().map(str::to_string)
}

fn answered(answer: HttpAnswer) -> Result<Value, String> {
    if !answer.ok() {
        return Err(read_error(&answer));
    }
    answer.json().ok_or_else(|| "the answer is not JSON".to_string())
}

async fn cloud(id: &str, audio: &Audio, env: &EnvMap, http: &Arc<dyn Http>, model: String) -> Result<Heard, String> {
    let key = env.get(key_env(id)).cloned().unwrap_or_default();
    let lang = language_hint(env);
    match id {
        "elevenlabs" => {
            let attempt = |model: &str| {
                let mut after = Vec::new();
                if let Some(lang) = &lang {
                    after.push(("language_code", lang.as_str()));
                }
                after.push(("diarize", "false"));
                after.push(("tag_audio_events", "false"));
                let body = form(audio, &[("model_id", model)], &after);
                http.send(upload("https://api.elevenlabs.io/v1/speech-to-text", body).header("xi-api-key", &key))
            };
            let mut used = model.clone();
            let mut answer = attempt(&model).await?;
            // an account without the new model says 4xx on the model id
            if (400..500).contains(&answer.status) && model != "scribe_v1" {
                used = "scribe_v1".into();
                answer = attempt("scribe_v1").await?;
            }
            let data = answered(answer)?;
            let first = &data["transcripts"][0];
            let text = text_of(&data["text"]).or_else(|| text_of(&first["text"])).unwrap_or_default();
            Ok(Heard { transcript: trim(&text).into(), language: text_of(&data["language_code"]).or_else(|| text_of(&first["language_code"])), model: used })
        }
        "openai" => {
            let prompt = match env.get("STT_PROMPT") {
                Some(raw) => (!trim(raw).is_empty()).then(|| trim(raw).to_string()),
                None => Some(DEFAULT_PROMPT.into()),
            };
            let base = get(env, "OPENAI_BASE_URL");
            let base = if base.is_empty() { "https://api.openai.com/v1" } else { base }.trim_end_matches('/').to_string();
            let attempt = |model: &str| {
                let mut after = Vec::new();
                if let Some(prompt) = &prompt {
                    after.push(("prompt", prompt.as_str()));
                }
                if let Some(lang) = &lang {
                    let new = model.starts_with("gpt-transcribe") || model.starts_with("gpt-live-transcribe");
                    after.push((if new { "languages[]" } else { "language" }, lang.as_str()));
                }
                let body = form(audio, &[("model", model)], &after);
                http.send(upload(format!("{base}/audio/transcriptions"), body).header("authorization", format!("Bearer {key}")))
            };
            let mut used = model.clone();
            let mut answer = attempt(&model).await?;
            if answer.status == 400 && model != "gpt-4o-transcribe" {
                used = "gpt-4o-transcribe".into();
                answer = attempt("gpt-4o-transcribe").await?;
            }
            let data = answered(answer)?;
            let detected = &data["languages"][0];
            let language = text_of(detected).or_else(|| text_of(&detected["code"])).or_else(|| text_of(&data["language"]));
            Ok(Heard { transcript: trim(data["text"].as_str().unwrap_or_default()).into(), language, model: used })
        }
        "deepgram" => {
            let enc = |s: &str| s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.*".contains(&b) { char::from(b).to_string() } else { format!("%{b:02X}") }).collect::<String>();
            let url = format!(
                "https://api.deepgram.com/v1/listen?model={}&smart_format=true&punctuate=true&language={}",
                enc(&model),
                enc(lang.as_deref().unwrap_or("multi"))
            );
            let mime: String = if audio.mime.is_empty() { "application/octet-stream".into() } else { audio.mime.chars().filter(|c| !c.is_control()).collect() };
            let request = HttpRequest::post(url, audio.bytes.clone(), CLOUD_TIMEOUT_MS).header("authorization", format!("Token {key}")).header("content-type", mime);
            let data = answered(http.send(request).await?)?;
            let channel = &data["results"]["channels"][0];
            Ok(Heard {
                transcript: trim(channel["alternatives"][0]["transcript"].as_str().unwrap_or_default()).into(),
                language: text_of(&channel["detected_language"]).or(lang),
                model,
            })
        }
        _ => {
            // no `prompt` for a Whisper model: it makes it invent words on silence
            let mut after = vec![("response_format", "json")];
            if let Some(lang) = &lang {
                after.push(("language", lang.as_str()));
            }
            let body = form(audio, &[("model", model.as_str())], &after);
            let request = upload("https://api.groq.com/openai/v1/audio/transcriptions", body).header("authorization", format!("Bearer {key}"));
            let data = answered(http.send(request).await?)?;
            Ok(Heard { transcript: trim(data["text"].as_str().unwrap_or_default()).into(), language: text_of(&data["language"]).or(lang), model })
        }
    }
}

/// A private folder of its own (`mkdtemp`), removed with everything in it.
struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Result<Self, String> {
        for n in 0..100u32 {
            let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0);
            let path = std::env::temp_dir().join(format!("stt-{}-{nanos}-{n}", std::process::id()));
            let mut builder = std::fs::DirBuilder::new();
            #[cfg(unix)]
            std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
            match builder.create(&path) {
                Ok(()) => return Ok(Self(path)),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e.to_string()),
            }
        }
        Err("no temporary folder".into())
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn run(bin: &Path, args: &[std::ffi::OsString], timeout_ms: u64, label: &str) -> Result<String, String> {
    let child = tokio::process::Command::new(bin).args(args).kill_on_drop(true).output();
    let out = tokio::time::timeout(Duration::from_millis(timeout_ms), child)
        .await
        .map_err(|_| format!("{label}: timed out"))?
        .map_err(|e| format!("{label}: {e}"))?;
    if !out.status.success() {
        let err: Vec<char> = String::from_utf8_lossy(&out.stderr).chars().collect();
        let tail: String = err[err.len().saturating_sub(300)..].iter().collect();
        return Err(format!("{label}: {tail}"));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

async fn local(audio: &Audio, cfg: LocalConfig) -> Result<Heard, String> {
    let (Some(whisper), Some(ffmpeg), Some(model)) = (cfg.whisper, cfg.ffmpeg, cfg.model) else {
        return Err("whisper locale non installato (servono whisper-cli, ffmpeg e un modello ggml-*.bin)".into());
    };
    let dir = TempDir::new()?;
    let source = dir.0.join(format!("in.{}", extension(audio)));
    let wav = dir.0.join("out.wav");
    tokio::fs::write(&source, &audio.bytes).await.map_err(|e| e.to_string())?;
    let args: Vec<std::ffi::OsString> =
        ["-i".into(), source.into(), "-ar".into(), "16000".into(), "-ac".into(), "1".into(), wav.clone().into(), "-y".into()].into();
    run(&ffmpeg, &args, FFMPEG_TIMEOUT_MS, "ffmpeg").await?;
    let cores = std::thread::available_parallelism().map(usize::from).unwrap_or(4);
    let threads = cores.saturating_sub(2).clamp(2, 8).to_string();
    let language = cfg.language.unwrap_or_else(|| "auto".into());
    let args: Vec<std::ffi::OsString> = vec![
        "-m".into(),
        model.clone().into(),
        "-l".into(),
        language.into(),
        "-t".into(),
        threads.into(),
        "-f".into(),
        wav.into(),
        "--no-timestamps".into(),
        "--no-prints".into(),
    ];
    let out = run(&whisper, &args, WHISPER_TIMEOUT_MS, "whisper-cli").await?;
    let noise = |line: &str| {
        let Some((head, _)) = line.split_once(':') else { return false };
        let head = head.trim_end().to_lowercase();
        ["whisper", "ggml", "system", "main", "encoder", "decoder"]
            .iter()
            .any(|p| head.strip_prefix(p).is_some_and(|rest| rest.chars().all(|c| c.is_ascii_lowercase() || c == '_')))
    };
    let lines: Vec<&str> = out.lines().filter(|l| !noise(l) && !trim(l).is_empty()).collect();
    let transcript = lines.join(" ").split_whitespace().collect::<Vec<_>>().join(" ");
    Ok(Heard { transcript, language: None, model: format!("whisper.cpp {}", file_name(&model)) })
}

/// The first engine that answers wins; each one that fails leaves its reason.
pub async fn transcribe(audio: Audio, env: &EnvMap, keys: &KeyVerdicts, http: &Arc<dyn Http>) -> Result<Value, SttError> {
    let (chain, all) = chain(env, keys);
    if chain.is_empty() {
        let why: Vec<String> = all.iter().map(|p| format!("{}: {}", p.id, p.reason.as_deref().unwrap_or("?"))).collect();
        return Err(SttError { message: format!("nessun provider di trascrizione disponibile: {}", why.join(" · ")), tried: 0 });
    }
    let mut attempts: Vec<(&str, String)> = Vec::new();
    for provider in chain {
        let started = Instant::now();
        let model = model_for(provider.id, env);
        let heard = if provider.id == "local" { local(&audio, local_config(env)).await } else { cloud(provider.id, &audio, env, http, model).await };
        match heard {
            Ok(out) => {
                let transcript = if is_silence_artifact(&out.transcript) { String::new() } else { out.transcript.clone() };
                if transcript.is_empty() {
                    empty(&audio, env, provider.id, &out);
                }
                let mut result = json!({
                    "transcript": transcript,
                    "provider": provider.id,
                    "model": out.model,
                    "language": out.language,
                    "durationMs": started.elapsed().as_millis() as u64,
                });
                if !attempts.is_empty() {
                    result["attempts"] = attempts.iter().map(|(p, e)| json!({ "provider": p, "error": e })).collect();
                }
                return Ok(result);
            }
            Err(why) => {
                for status in [401u16, 403] {
                    if why.strip_prefix(&format!("HTTP {status}")).is_some_and(|rest| !rest.starts_with(|c: char| c.is_ascii_alphanumeric())) {
                        keys.mark_rejected(provider.id, env, status);
                    }
                }
                eprintln!("[stt] provider {} caduto, passo al successivo: {}", provider.id, js::slice_units(&why, 200));
                attempts.push((provider.id, why));
            }
        }
    }
    let all: Vec<String> = attempts.iter().map(|(p, e)| format!("{p}: {e}")).collect();
    Err(SttError { message: format!("trascrizione fallita su {} provider: {}", attempts.len(), all.join(" · ")), tried: attempts.len() })
}

/// An empty transcript is logged with its cause; the audio is kept only if
/// `STT_DUMP_DIR` asks for it.
fn empty(audio: &Audio, env: &EnvMap, provider: &str, out: &Heard) {
    if let Some(dump) = env.get("STT_DUMP_DIR").filter(|d| !d.is_empty()) {
        let now = now_ms();
        let name = Path::new(dump).join(format!("stt-vuoto-{now}.{}", extension(audio)));
        match std::fs::write(&name, &audio.bytes) {
            Ok(()) => eprintln!("[stt] audio del vuoto conservato in {}", name.display()),
            Err(e) => eprintln!("[stt] STT_DUMP_DIR non scrivibile: {e}"),
        }
    }
    let raw = trim(&out.transcript);
    let said = if raw.is_empty() {
        "il motore non ha risposto NIENTE".to_string()
    } else {
        format!("il motore ha risposto {:?}, filtrato come silenzio", js::slice_units(raw, 80))
    };
    eprintln!("[stt] trascrizione VUOTA da {provider} ({}) su {} byte di {}: {said}", out.model, audio.bytes.len(), audio.mime);
}
