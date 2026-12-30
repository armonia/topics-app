//! Strato canali di Jarvis: WhatsApp e Discord dentro, coda di consegna durevole fuori,
//! turni passati a un motore esterno e cron. Processo separato da Topics.

pub mod awake;
pub mod bg;
pub mod card;
pub mod card_reply;
pub mod digest_reply;
pub mod channel;
pub mod chat_beat;
pub mod channels;
pub mod compat;
pub mod cron;
pub mod detach_run;
pub mod detached;
#[cfg(feature = "whatsapp")]
pub mod whatsapp_import;
pub mod markup;
pub mod mcp_auth;
pub mod mentions;
pub mod media;
pub mod migrate;
pub mod engine;
pub mod fuso;
pub mod outbox;
pub mod owner_beat;
pub mod policy;
pub mod primary_lease;
pub mod probe;
pub mod prod_guard;
mod revalidate;
pub mod promises;
pub mod quiet;
pub mod quota;
pub mod retro;
pub mod route;
pub mod runlog;
pub mod rules;
pub mod health;
pub mod heat;
pub mod relay;
pub mod topics_cron;
pub mod host_role;
pub mod instance;
pub mod secrets;
pub mod launch;
pub mod tick;
pub mod tool_words;
pub mod wake;
pub mod store;
pub mod tags;
pub mod envvar;
pub mod status_dots;
pub mod texts;
pub mod threads;
pub mod turn;
pub mod voice;
pub mod wall_reap;

/// La cartella dei dati: `JARVIS_CHANNELS_HOME`, altrimenti quella del servizio (Library su macOS, XDG altrove).
/// Una sola fonte: il 03/11 il motore leggeva la variabile da solo e un `resume` lanciato a mano girava senza cartella.
pub fn home_dir() -> std::path::PathBuf {
    resolve_home(crate::envvar::var("JARVIS_CHANNELS_HOME").ok())
}

/// `home_dir` with the variable passed in, so the guard can be tested without touching the process environment.
pub(crate) fn resolve_home(configured: Option<String>) -> std::path::PathBuf {
    let home = match configured {
        Some(path) => std::path::PathBuf::from(path),
        None if prod_guard::under_test() => test_home(),
        None => service_home(),
    };
    prod_guard::check_data_path(&home).unwrap_or_else(|error| panic!("{error}"));
    home
}

fn test_home() -> std::path::PathBuf {
    static TEST_HOME: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();
    TEST_HOME.get_or_init(|| {
        let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let folder = std::env::temp_dir().join(format!("jc-test-home-{}-{nonce}", std::process::id()));
        std::fs::create_dir(&folder).expect("create isolated jarvis-channels test data folder");
        folder
    })
    .clone()
}

/// The data folder of the installed service: Library on macOS, XDG elsewhere.
fn service_home() -> std::path::PathBuf {
    let home = std::path::PathBuf::from(std::env::var("HOME").unwrap_or_default());
    if cfg!(target_os = "macos") {
        home.join("Library/Application Support/jarvis-channels")
    } else {
        std::env::var("XDG_DATA_HOME").ok().filter(|d| !d.is_empty()).map(std::path::PathBuf::from).unwrap_or_else(|| home.join(".local/share")).join("jarvis-channels")
    }
}
