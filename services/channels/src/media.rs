//! Allegati: quelli in arrivo si salvano in `<home>/media/in` e il motore li passa all'agente per percorso;
//! quelli in uscita partono da un percorso locale (`manda --file`, `invia --file`).
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};

static DIR: OnceLock<PathBuf> = OnceLock::new();
static SEQ: AtomicU64 = AtomicU64::new(0);

/// Dove salvare; i file vecchi si tolgono qui all'avvio e poi ogni giorno (`prune`).
pub fn set_dir(dir: PathBuf) {
    let _ = std::fs::create_dir_all(&dir);
    prune_dir(&dir);
    let _ = DIR.set(dir);
}

/// Allegati oltre due settimane (OpenClaw ne aveva 38 mila) e wav di trascrizioni interrotte oltre un giorno.
fn prune_dir(dir: &Path) {
    let now = std::time::SystemTime::now();
    let (old, day) = (now - std::time::Duration::from_secs(14 * 86400), now - std::time::Duration::from_secs(86400));
    let parent = dir.parent().map(Path::to_path_buf);
    for d in std::iter::once(dir.to_path_buf()).chain(parent) {
        for e in std::fs::read_dir(&d).into_iter().flatten().flatten() {
            let wav = e.path().extension().is_some_and(|x| x == "wav");
            let limit = if wav { day } else if d == dir { old } else { continue };
            if e.metadata().and_then(|m| m.modified()).is_ok_and(|t| t < limit) && e.path().is_file() {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
}

pub fn prune() {
    if let Some(d) = DIR.get() {
        prune_dir(d);
    }
}

// oltre questo un allegato non si tiene: un video enorme riempiva disco e memoria per niente
pub const MAX_BYTES: usize = 50 << 20;

pub fn save(bytes: &[u8], ext: &str) -> Option<String> {
    if bytes.len() > MAX_BYTES {
        return None;
    }
    let dir = DIR.get()?;
    // il pid: due `send` insieme (processi diversi) a pari millisecondo si scrivevano sullo stesso file
    let name = format!("{}-{}-{}.{}", crate::store::now_ms(), std::process::id(), SEQ.fetch_add(1, Ordering::SeqCst), ext.trim_start_matches('.'));
    let p = dir.join(name);
    std::fs::write(&p, bytes).ok()?;
    Some(p.to_string_lossy().into())
}

pub fn ext_for(mime: Option<&str>, fallback: &str) -> String {
    let m = mime.unwrap_or("").split(';').next().unwrap_or("").trim();
    match m {
        "image/jpeg" => "jpg".into(),
        "image/png" => "png".into(),
        "image/webp" => "webp".into(),
        "image/gif" => "gif".into(),
        "audio/ogg" => "ogg".into(),
        "audio/mpeg" => "mp3".into(),
        "audio/mp4" => "m4a".into(),
        "video/mp4" => "mp4".into(),
        "application/pdf" => "pdf".into(),
        _ => m.rsplit('/').next().filter(|s| !s.is_empty() && s.len() <= 5 && s.chars().all(|c| c.is_ascii_alphanumeric())).unwrap_or(fallback).into(),
    }
}

pub fn mime_of(path: &str) -> &'static str {
    match Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "pdf" => "application/pdf",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "m4a" => "audio/mp4",
        "wav" => "audio/wav",
        "ogg" | "opus" => "audio/ogg",
        "mp3" => "audio/mpeg",
        "txt" | "md" | "log" => "text/plain",
        "csv" => "text/csv",
        "json" => "application/json",
        "zip" => "application/zip",
        _ => "application/octet-stream",
    }
}

/// Come un file deve apparire in chat: un video si guarda, un vocale si ascolta, il resto è un documento.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Kind {
    Image,
    Video,
    Voice,
    Audio,
    Document,
}

pub fn kind_of(path: &str) -> Kind {
    let m = mime_of(path);
    if is_image(path) {
        Kind::Image
    } else if m.starts_with("video/") {
        Kind::Video
    } else if m == "audio/ogg" {
        Kind::Voice
    } else if m.starts_with("audio/") {
        Kind::Audio
    } else {
        Kind::Document
    }
}

/// Un video pronto per WhatsApp: mp4 (gli altri formati lì non si riproducono), un fotogramma
/// d'anteprima e la durata. Senza ffmpeg resta com'è, senza anteprima.
pub struct PreparedVideo {
    pub path: String,
    pub thumb: Option<Vec<u8>>,
    pub seconds: Option<u32>,
}

pub async fn prepare_video(path: &str) -> PreparedVideo {
    use tokio::process::Command;
    let quiet = |c: &mut Command| {
        c.stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).kill_on_drop(true);
    };
    let tmp = std::env::temp_dir().join(format!("jarvis-video-{}-{}", crate::store::now_ms(), SEQ.fetch_add(1, Ordering::SeqCst)));
    let mut out = path.to_string();
    if mime_of(path) != "video/mp4" {
        let mp4 = format!("{}.mp4", tmp.display());
        let mut c = Command::new("ffmpeg");
        c.args(["-loglevel", "error", "-y", "-i", path, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", &mp4]);
        quiet(&mut c);
        if let Ok(Ok(st)) = tokio::time::timeout(std::time::Duration::from_secs(600), c.status()).await {
            if st.success() {
                out = mp4;
            }
        }
    }
    let jpg = format!("{}.jpg", tmp.display());
    let mut c = Command::new("ffmpeg");
    c.args(["-loglevel", "error", "-y", "-i", &out, "-frames:v", "1", "-vf", "scale=320:-2", "-q:v", "6", &jpg]);
    quiet(&mut c);
    let thumb = match tokio::time::timeout(std::time::Duration::from_secs(60), c.status()).await {
        Ok(Ok(st)) if st.success() => std::fs::read(&jpg).ok(),
        _ => None,
    };
    let _ = std::fs::remove_file(&jpg);
    let mut c = Command::new("ffprobe");
    c.args(["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", &out]);
    quiet(&mut c);
    let seconds = match tokio::time::timeout(std::time::Duration::from_secs(30), c.output()).await {
        Ok(Ok(o)) => String::from_utf8_lossy(&o.stdout).trim().parse::<f64>().ok().map(|d| d.round() as u32),
        _ => None,
    };
    PreparedVideo { path: out, thumb, seconds }
}

/// Il testo senza le righe `MEDIA:<percorso>` e i percorsi che portavano, nell'ordine (convenzione di OpenClaw: gli agenti la
/// scrivono ancora, nei loro invii e nel testo finale di un turno).
fn split_media_lines(text: &str) -> (Vec<&str>, Vec<String>) {
    let mut kept = Vec::new();
    let mut paths = Vec::new();
    for line in text.lines() {
        match line.trim().strip_prefix("MEDIA:") {
            Some(p) => paths.push(p.trim().trim_matches(['`', '"', '\'']).trim().to_string()),
            None => kept.push(line),
        }
    }
    (kept, paths)
}

/// Il file locale che una riga `MEDIA:` indica, col percorso assoluto; altrimenti perché non si può allegare.
fn check_media_path(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.contains("://") {
        return Err(format!("MEDIA:{raw}: serve il percorso di un file locale"));
    }
    match std::fs::canonicalize(crate::engine::exp(raw)) {
        Ok(abs) if abs.is_file() => Ok(abs.to_string_lossy().into()),
        Ok(_) => Err(format!("MEDIA:{raw}: non è un file")),
        Err(e) => Err(format!("MEDIA:{raw}: {e}")),
    }
}

/// Una riga `MEDIA:<percorso>` dentro il testo di un invio (`jc s`, `jc send-to`) è l'allegato, non parole: esce dal testo e il
/// file diventa il `--file` del messaggio. Il 17/11 (outbox 8422) il testo grezzo «MEDIA:/Users/…/riepilogo.jpg» è arrivato ad
/// il proprietario al posto dell'immagine. Un solo allegato per messaggio: due righe, o una riga e un `--file`, sono un errore. Un file
/// che non c'è (o un indirizzo web) è un errore, e chi chiama non manda niente. Senza righe `MEDIA:` torna il testo com'è.
pub fn take_media_lines(text: &str, file: Option<String>) -> Result<(String, Option<String>), String> {
    let (kept, paths) = split_media_lines(text);
    if paths.is_empty() {
        return Ok((text.to_string(), file));
    }
    if paths.len() > 1 || file.is_some() {
        return Err("un solo allegato per messaggio: manda un messaggio per ogni file (righe MEDIA: e --file insieme non vanno)".into());
    }
    check_media_path(&paths[0]).map(|abs| (kept.join("\n"), Some(abs)))
}

/// What a walled (guest) turn may attach: the folders of the turn and the files that arrived with it, both fixed by the
/// engine, never by the guest. Paths are canonical, so the check compares real paths.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct GuestScope {
    pub dirs: Vec<PathBuf>,
    pub files: Vec<PathBuf>,
}

/// Variables through which the engine hands the scope to the bridge, and the bridge to `send`: one path per line.
pub const GUEST_DIRS_VAR: &str = "JARVIS_GUEST_DIRS";
pub const GUEST_FILES_VAR: &str = "JARVIS_GUEST_FILES";

impl GuestScope {
    /// Canonical paths of what exists; a folder or file that does not resolve is left out (fails closed).
    pub fn new<S: AsRef<str>>(dirs: &[S], files: &[S]) -> GuestScope {
        let real = |list: &[S]| list.iter().filter_map(|p| std::fs::canonicalize(crate::engine::exp(p.as_ref().trim())).ok()).collect::<Vec<_>>();
        GuestScope { dirs: real(dirs), files: real(files) }
    }

    /// The scope the engine put in the environment of the bridge; None when the variable is not there (not a walled turn).
    pub fn from_env() -> Option<GuestScope> {
        let dirs = crate::envvar::var(GUEST_DIRS_VAR).ok()?;
        let files = crate::envvar::var(GUEST_FILES_VAR).unwrap_or_default();
        let lines = |s: &str| s.lines().filter(|l| !l.trim().is_empty()).map(str::to_string).collect::<Vec<_>>();
        Some(GuestScope::new(&lines(&dirs), &lines(&files)))
    }

    /// The two variables for the environment of the bridge.
    pub fn env(&self) -> Vec<(String, String)> {
        let join = |l: &[PathBuf]| l.iter().map(|p| p.display().to_string()).collect::<Vec<_>>().join("\n");
        vec![(GUEST_DIRS_VAR.to_string(), join(&self.dirs)), (GUEST_FILES_VAR.to_string(), join(&self.files))]
    }
}

/// The real path of a file a guest names, or why it cannot leave. The last component is never followed (a link is
/// refused), the folders above it are resolved, and the result must sit in a folder of the turn or be one of its files.
/// A file with more than one name (hard link) is refused: its path is inside, its content may come from outside.
#[cfg(unix)]
fn guest_file(raw: &str, scope: &GuestScope) -> Result<(PathBuf, std::fs::Metadata), String> {
    use std::os::unix::fs::MetadataExt;
    if raw.is_empty() || raw.contains("://") {
        return Err(format!("MEDIA:{raw}: serve il percorso di un file locale"));
    }
    let p = crate::engine::exp(raw);
    let (Some(parent), Some(name)) = (p.parent().filter(|_| p.is_absolute()), p.file_name()) else {
        return Err(format!("MEDIA:{raw}: serve un percorso assoluto"));
    };
    let real = std::fs::canonicalize(parent).map_err(|e| format!("MEDIA:{raw}: {e}"))?.join(name);
    let meta = std::fs::symlink_metadata(&real).map_err(|e| format!("MEDIA:{raw}: {e}"))?;
    if meta.file_type().is_symlink() {
        return Err(format!("MEDIA:{raw}: è un collegamento, non parte dal muro"));
    }
    if !meta.is_file() {
        return Err(format!("MEDIA:{raw}: non è un file"));
    }
    if meta.nlink() > 1 {
        return Err(format!("MEDIA:{raw}: ha più nomi sul disco (link fisico), non parte dal muro"));
    }
    if !(scope.dirs.iter().any(|d| real.starts_with(d)) || scope.files.contains(&real)) {
        return Err(format!("MEDIA:{raw}: {} è fuori dalle cartelle di questo turno", real.display()));
    }
    Ok((real, meta))
}

/// A copy of the checked file, made now: the queue reads the file at delivery (Discord, WhatsApp), and by then the guest
/// could have put a link to anything in its place. The file is opened without following a link and must be the same
/// inode that was checked.
#[cfg(unix)]
fn copy_checked(real: &Path, checked: &std::fs::Metadata, out_dir: &Path) -> Result<PathBuf, String> {
    use std::io::Read;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let mut f = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(real).map_err(|e| format!("{}: {e}", real.display()))?;
    let now = f.metadata().map_err(|e| e.to_string())?;
    if now.dev() != checked.dev() || now.ino() != checked.ino() || !now.is_file() {
        return Err(format!("{} è cambiato durante l'invio", real.display()));
    }
    let mut bytes = Vec::new();
    f.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    let _ = std::fs::create_dir_all(out_dir);
    let ext = real.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    let copy = out_dir.join(format!("{}-{}-{}{ext}", crate::store::now_ms(), std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
    std::fs::write(&copy, bytes).map_err(|e| format!("{}: {e}", copy.display()))?;
    Ok(copy)
}

// Guest turns run only on macOS (`engine::guest_refusal`): elsewhere nothing a guest names leaves.
#[cfg(not(unix))]
fn guest_file(raw: &str, _scope: &GuestScope) -> Result<(PathBuf, std::fs::Metadata), String> {
    Err(format!("MEDIA:{raw}: allegati degli ospiti non disponibili su questo sistema"))
}
#[cfg(not(unix))]
fn copy_checked(real: &Path, _checked: &std::fs::Metadata, _out_dir: &Path) -> Result<PathBuf, String> {
    Err(format!("{}: allegati degli ospiti non disponibili su questo sistema", real.display()))
}

/// The `MEDIA:` lines of a walled turn (its `jc s` and its final text). A line becomes the attachment only if its file
/// passes `guest_file`; it leaves as a copy made now (`copy_checked`). Every other line is dropped and its reason
/// returned, for the log: until 14/12 a guest's `MEDIA:~/.ssh/<file>` was attached with only a `canonicalize`, and the
/// channel read the file at delivery. `has_file`: the message already carries a file (`--file`), so no line is taken.
pub fn guest_media_lines(text: &str, scope: &GuestScope, has_file: bool, out_dir: &Path) -> (String, Option<String>, Vec<String>) {
    let (kept, paths) = split_media_lines(text);
    if paths.is_empty() {
        return (text.to_string(), None, Vec::new());
    }
    let mut file = None;
    let mut refused = Vec::new();
    for raw in &paths {
        if has_file || file.is_some() {
            refused.push(format!("MEDIA:{raw}: un solo allegato per messaggio"));
            continue;
        }
        match guest_file(raw, scope).and_then(|(real, meta)| copy_checked(&real, &meta, out_dir)) {
            Ok(copy) => file = Some(copy.display().to_string()),
            Err(why) => refused.push(why),
        }
    }
    (kept.join("\n").trim_end().to_string(), file, refused)
}

/// Il testo ha almeno una riga `MEDIA:`.
pub fn has_media_line(text: &str) -> bool {
    text.lines().any(|l| l.trim().starts_with("MEDIA:"))
}

/// Lo stesso per ciò che la coda consegna (testo finale di un turno, esiti, uscite dei cron): lì nessuno può rispondere con un
/// errore, quindi parte comunque il testo. Il primo file che c'è diventa l'allegato; ogni riga che non si può allegare (file
/// assente, indirizzo web, secondo file) lascia in fondo una riga «⚠️ allegato non trovato: <nome>», col solo nome del file:
/// il percorso del Mac non esce mai. Senza righe `MEDIA:` torna il testo com'è.
pub fn deliver_media_lines(text: &str) -> (String, Option<String>) {
    let (kept, paths) = split_media_lines(text);
    if paths.is_empty() {
        return (text.to_string(), None);
    }
    let name = |p: &str| std::path::Path::new(p).file_name().map_or_else(|| p.to_string(), |n| n.to_string_lossy().into_owned());
    let mut file: Option<String> = None;
    let mut warnings: Vec<String> = Vec::new();
    for raw in &paths {
        match check_media_path(raw) {
            Ok(abs) if file.is_none() => file = Some(abs),
            Ok(abs) => warnings.push(format!("⚠️ un solo allegato per messaggio, non allegato: {}", name(&abs))),
            Err(_) => warnings.push(format!("⚠️ allegato non trovato: {}", name(raw))),
        }
    }
    let body = kept.join("\n");
    let body = body.trim_end();
    let out = match (body.is_empty(), warnings.is_empty()) {
        (_, true) => body.to_string(),
        (true, false) => warnings.join("\n"),
        (false, false) => format!("{body}\n\n{}", warnings.join("\n")),
    };
    (out, file)
}

pub fn is_image(path: &str) -> bool {
    matches!(mime_of(path), "image/jpeg" | "image/png" | "image/webp")
}

/// Chi ha mandato un vocale riceve un vocale: basta un allegato audio nel messaggio arrivato.
/// Risposte a voce a chi manda un vocale: spente di default (il proprietario, 06/11: «non rispondermi con vocali, scrivimi»).
/// Si riaccendono solo con JARVIS_VOICE_REPLIES=1; il vocale su richiesta (`speak`) resta.
pub fn voice_replies_on() -> bool {
    crate::envvar::var("JARVIS_VOICE_REPLIES").is_ok_and(|v| v == "1")
}

pub fn wants_voice(media: &[String]) -> bool {
    media.iter().any(|f| matches!(kind_of(f), Kind::Voice | Kind::Audio))
}

/// Il testo che si legge ad alta voce: niente indirizzi, codice o segni di formattazione, che a voce sono rumore.
pub fn speakable(text: &str) -> String {
    clean_for_speech(text).chars().take(SPEAKABLE_MAX).collect()
}

const SPEAKABLE_MAX: usize = 3000;

fn clean_for_speech(text: &str) -> String {
    let url = regex::Regex::new(r"https?://\S+").unwrap();
    let t = url.replace_all(text, "nel messaggio scritto");
    let t: String = t.chars().filter(|c| !matches!(c, '*' | '_' | '`' | '#' | '>' | '|')).collect();
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Il vocale porta il testo intero: oltre il tetto di `speakable` la coda si perderebbe, e allora il testo va scritto.
pub fn fits_voice(text: &str) -> bool {
    clean_for_speech(text).chars().count() <= SPEAKABLE_MAX
}

/// Un link in una risposta parlata va anche scritto: a voce non si copia.
pub fn needs_text_too(text: &str) -> bool {
    text.contains("http://") || text.contains("https://")
}

const TTS_VOICE: &str = "it-IT-GiuseppeMultilingualNeural";

/// Il testo diventa un vocale ogg/opus con la voce cloud gratuita di Microsoft (edge-tts, niente chiave né modello sul Mac).
/// None se non riesce: allora parte il testo e basta.
pub async fn speak(text: &str) -> Option<String> {
    use std::process::Stdio;
    use tokio::process::Command;
    let t = speakable(text);
    if t.is_empty() {
        return None;
    }
    // uvx prende l'ultima edge-tts: Microsoft cambia il gettone del servizio, e la 7.2.7 installata riceveva 403 (04/11)
    let (bin, pre): (String, Vec<&str>) = match std::env::var("EDGE_TTS_BIN") {
        Ok(b) => (b, vec![]),
        Err(_) => ("/opt/homebrew/bin/uvx".into(), vec!["edge-tts"]),
    };
    let dir = std::env::temp_dir().join(format!("jc-voce-{}-{}", std::process::id(), crate::store::now_ms()));
    std::fs::create_dir_all(&dir).ok()?;
    let (mp3, ogg) = (dir.join("v.mp3"), dir.join("v.ogg"));
    let voice = crate::envvar::var("JARVIS_TTS_VOICE").unwrap_or_else(|_| TTS_VOICE.into());
    let tts = Command::new(&bin).args(&pre).args(["--voice", &voice, "--text", &t, "--write-media"]).arg(&mp3)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).status();
    let ok = matches!(tokio::time::timeout(std::time::Duration::from_secs(60), tts).await, Ok(Ok(s)) if s.success());
    // WhatsApp lo mostra come vocale solo in ogg/opus
    let ok = ok && {
        let ff = Command::new("ffmpeg").args(["-loglevel", "error", "-y", "-i"]).arg(&mp3).args(["-c:a", "libopus", "-b:a", "32k", "-ar", "48000", "-ac", "1"]).arg(&ogg)
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).status();
        matches!(tokio::time::timeout(std::time::Duration::from_secs(60), ff).await, Ok(Ok(s)) if s.success())
    };
    let out = if ok { std::fs::read(&ogg).ok().and_then(|b| save(&b, "ogg")) } else { None };
    let _ = std::fs::remove_dir_all(&dir);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extensions_and_types() {
        assert_eq!(ext_for(Some("audio/ogg; codecs=opus"), "bin"), "ogg");
        assert_eq!(ext_for(None, "jpg"), "jpg");
        assert!(is_image("/x/a.PNG") && !is_image("/x/a.pdf"));
        assert_eq!(kind_of("/x/a.MOV"), Kind::Video);
        assert_eq!(kind_of("/x/v.ogg"), Kind::Voice);
        assert_eq!(kind_of("/x/a.mp3"), Kind::Audio);
    }

    /// Un vocale in arrivo chiede un vocale in risposta; i link non si leggono ma si scrivono.
    #[test]
    fn a_voice_note_is_answered_with_a_voice_note() {
        assert!(wants_voice(&["/m/in/abc.ogg".into()]));
        assert!(wants_voice(&["/m/in/foto.jpg".into(), "/m/in/abc.m4a".into()]));
        assert!(!wants_voice(&["/m/in/foto.jpg".into()]));
        assert!(!wants_voice(&[]));
        assert_eq!(speakable("**Fatto**: guarda https://x.it/a?b=1 e `ls`"), "Fatto: guarda nel messaggio scritto e ls");
        assert!(needs_text_too("ecco https://x.it"));
        assert!(!needs_text_too("domani alle 9"));
        assert_eq!(kind_of("/x/a.zip"), Kind::Document);
    }
}
