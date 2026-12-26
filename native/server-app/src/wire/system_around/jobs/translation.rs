//! `POST /api/reasoning/translate` (`server/routes/reasoning-translation.ts`)
//! and `reasoning-translation/default.ts`.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use axum::body::Bytes;
use axum::response::Response;
use axum::routing::post;
use axum::{Extension, Router};
use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::{js, settings, Ctx, Db, Reply};
use topics_server_system_around::integrations::jsx;
use topics_server_system_around::integrations::ports::Sentences;
use topics_server_system_around::integrations::reasoning_translation::{AppleTranslator, SqliteStore, TranslationService, TranslationStore, IDLE_EXIT};

use crate::App;

const MAX_TEXT_UNITS: usize = 100_000;
/// `shared/reasoning-sentences.ts`.
const MIN_LETTERS: usize = 8;

/// `splitSentences`: Bun cuts with `Intl.Segmenter`. Here a sentence ends after
/// `.`, `!`, `?` or `…` followed by a space, and at a line break. A cut that
/// differs from the client's only leaves that sentence untranslated.
struct Cutter;

impl Sentences for Cutter {
    fn split(&self, text: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut piece = String::new();
        let mut chars = text.chars().peekable();
        while let Some(c) = chars.next() {
            piece.push(c);
            let ends = c == '\n' || (matches!(c, '.' | '!' | '?' | '…') && chars.peek().is_some_and(|n| n.is_whitespace()));
            if ends {
                while let Some(space) = chars.next_if(|n| n.is_whitespace() && *n != '\n') {
                    piece.push(space);
                }
                out.push(std::mem::take(&mut piece));
            }
        }
        if !piece.is_empty() {
            out.push(piece);
        }
        out
    }
    fn is_translatable(&self, sentence: &str) -> bool {
        let core = sentence.trim();
        core.chars().any(char::is_whitespace) && core.chars().filter(|c| c.is_alphabetic()).count() >= MIN_LETTERS
    }
}

fn chat_language(value: Option<&str>) -> Option<String> {
    let lower = value?.trim().to_lowercase();
    matches!(lower.as_str(), "it" | "en").then_some(lower)
}

/// The output language of the settings, else the interface's, else the default.
fn target(db: &Connection) -> String {
    let output: Option<String> = db.query_row("SELECT output_language FROM app_settings WHERE id = 1", [], |r| r.get(0)).optional().ok().flatten().flatten();
    chat_language(output.as_deref())
        .or_else(|| chat_language(settings::read(db).ok()?.get("language")?.as_str()))
        .unwrap_or_else(|| "it".into())
}

pub(super) type Translation = Mutex<(TranslationService, AppleTranslator)>;

/// The sentence cache. The helper takes its time, so each row has its own short
/// turn on the database: the writer is never held across a translation.
struct Cache {
    db: Db,
    runtime: tokio::runtime::Handle,
}

impl TranslationStore for Cache {
    fn get(&self, source_hash: &str, target: &str) -> Result<Option<String>, String> {
        let found = self.db.read_blocking(|db| Ok(SqliteStore { db }.get(source_hash, target)));
        found.map_err(|e| e.to_string())?
    }
    fn put(&self, source_hash: &str, target: &str, source_language: &str, text: &str) -> Result<(), String> {
        let row = [source_hash, target, source_language, text].map(str::to_string);
        let write = self.db.write(move |db| {
            db.execute(
                "INSERT OR REPLACE INTO reasoning_translations (source_hash, target_language, source_language, translated_text, created_at) VALUES (?, ?, ?, ?, ?)",
                rusqlite::params![row[0], row[1], row[2], row[3], js::iso_time(js::now_ms())],
            )
        });
        self.runtime.block_on(write).map(|_| ()).map_err(|e| e.to_string())
    }
}

async fn translate(ctx: Ctx, Extension(translation): Extension<Arc<Translation>>, body: Bytes) -> Response {
    let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let text = body["text"].as_str().filter(|t| !t.is_empty() && jsx::len16(t) <= MAX_TEXT_UNITS).map(str::to_string);
    // `ctx.json`, not `errorResponse`: the refusal carries `no-store`.
    let Some(text) = text else { return Reply::json_status(400, json!({ "error": "text must be a non-empty string of at most 100000 characters" })) };
    let runtime = tokio::runtime::Handle::current();
    let db = ctx.db.clone();
    let done = tokio::task::spawn_blocking(move || {
        let target = db.read_blocking(|db| Ok(target(db))).map_err(|e| e.to_string())?;
        let mut guard = translation.lock().unwrap_or_else(PoisonError::into_inner);
        let (service, translator) = &mut *guard;
        service.translate_text(translator, &Cache { db, runtime }, &Cutter, &text, &target)
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|answer| answer);
    match done {
        Ok(answer) => Reply::json(answer),
        Err(error) => {
            eprintln!("[reasoning] {error}");
            Reply::error(500, "Internal server error")
        }
    }
}

pub(super) fn install(app: &Arc<App>) {
    let cache = topics_server_core::dirs::app_data_dir().join("cache");
    let helper = configured_helper();
    app.services.put::<Translation>(Arc::new(Mutex::new((TranslationService::default(), AppleTranslator::new(&cache, helper)))));
}

/// Points the translation at another helper, `None` back to the configured one.
pub(super) fn set_helper(app: &App, path: Option<String>) {
    let translation = app.services.get::<Translation>();
    let mut state = translation.lock().unwrap_or_else(PoisonError::into_inner);
    state.1.set_helper(path.map(Into::into).or_else(configured_helper));
}

fn configured_helper() -> Option<std::path::PathBuf> {
    std::env::var_os("TOPICS_REASONING_HELPER").filter(|v| !v.is_empty()).map(Into::into)
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    Router::new().route("/api/reasoning/translate", post(translate).fallback(super::unmatched)).layer(Extension(app.services.get::<Translation>()))
}

/// The helper holds a model in memory: it goes after five idle minutes.
pub(super) fn start(app: &Arc<App>) {
    let translation = app.services.get::<Translation>();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(IDLE_EXIT.min(Duration::from_secs(60)));
        loop {
            tick.tick().await;
            // A translation in flight is not idle.
            if let Ok(mut guard) = translation.try_lock() {
                guard.1.stop_if_idle();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sentence_ends_at_its_mark_and_nothing_is_lost() {
        let text = "First sentence here. Is v1.2 one word? Yes!\nLast line";
        let pieces = Cutter.split(text);
        assert_eq!(pieces, ["First sentence here. ", "Is v1.2 one word? ", "Yes!", "\n", "Last line"]);
        assert_eq!(pieces.concat(), text);
        assert!(Cutter.is_translatable("This one is long enough."));
        assert!(!Cutter.is_translatable("/a/very/long/path.txt"));
    }
}
