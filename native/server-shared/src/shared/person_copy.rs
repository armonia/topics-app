//! `shared/person-copy.ts`: the system texts a person reads in a card thread.
//! The sentences are Italian by design, byte for byte those of the TypeScript.

use std::sync::LazyLock;

use crate::shared::relay_http::js_trim;

static FORBIDDEN: LazyLock<Vec<(&'static str, fancy_regex::Regex)>> = LazyLock::new(|| {
    // `\b` of these patterns is ASCII, `\s` is JavaScript's.
    const SPACE: &str = r"\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";
    const START: &str = r"(?<![A-Za-z0-9_])";
    const END: &str = r"(?![A-Za-z0-9_])";
    [
        ("hash", format!(r"{START}(?:[0-9a-f]{{8,40}}|(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{{7}}){END}")),
        ("path", format!(r#"(?:^|[{SPACE}(`"'«])(?:~/|/[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)+|[A-Za-z]:\\)"#)),
        ("iso", format!(r"{START}[0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}}[T ][0-9]{{2}}:[0-9]{{2}}")),
        ("tool", format!(r"`(?:[^`{SPACE}]*_[^`{SPACE}]*|[^`]*\([^`]*\)|(?:bun|git|gh|npm|npx|curl|sqlite3){END}[^`]*)`")),
    ]
    .into_iter()
    .filter_map(|(kind, pattern)| Some((kind, fancy_regex::Regex::new(&pattern).ok()?)))
    .collect()
});

/// `humanTextViolations`: the kinds of forbidden content, empty when clean.
pub fn human_text_violations(text: &str) -> Vec<&'static str> {
    FORBIDDEN.iter().filter(|(_, re)| re.is_match(text).unwrap_or(true)).map(|(kind, _)| *kind).collect()
}

/// `text.slice(0, max)` by UTF-16 units; a split pair reads U+FFFD.
fn slice_utf16(text: &str, max: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(max).collect();
    String::from_utf16_lossy(&units)
}

/// `Math.round`.
fn round(n: f64) -> f64 {
    (n + 0.5).floor()
}

fn reason_or_unsaid(reason: Option<&str>) -> &str {
    reason.unwrap_or("motivo non dichiarato") // allow-italian
}

pub fn duplicate_preview_note(other_title: &str) -> String {
    let title = slice_utf16(js_trim(other_title), 60);
    let named = if title.is_empty() { String::new() } else { format!(", «{title}»") };
    format!("L'anteprima è la stessa immagine di un'altra card{named}. Non è un blocco: due card sullo stesso pannello possono avere davvero la stessa immagine. Ma se è una svista, questa consegna non ha ancora un'evidenza sua.") // allow-italian
}

pub fn runs_on_node_note(node: &str) -> String {
    format!("Questa card gira sul nodo «{node}». Stato e commenti di servizio arrivano qui a ogni giro; il ramo torna a consegna fatta.") // allow-italian
}

pub fn node_keeps_old_copy_note(node: &str) -> String {
    format!("Il nodo «{node}» ha ancora la copia della consegna precedente e non la cancella: cancellala là, poi rimetti la card in coda.") // allow-italian
}

pub fn branch_from_node_note(node: &str, planted: bool, reason: Option<&str>) -> String {
    if planted {
        format!("Consegnato dal nodo «{node}»: il ramo è arrivato in questo checkout.") // allow-italian
    } else {
        format!("Consegnato dal nodo «{node}», ma il ramo non è arrivato: {}.", reason_or_unsaid(reason)) // allow-italian
    }
}

pub const NO_BRANCH_REQUEUE_NOTE: &str = "Ramo non consegnato dal nodo"; // allow-italian

pub fn no_branch_requeue_note(node: &str, reason: Option<&str>) -> String {
    format!("{NO_BRANCH_REQUEUE_NOTE} «{node}» ({}): la card torna in coda su un'altra macchina, e per questo repository il nodo resta escluso per un'ora.", reason_or_unsaid(reason)) // allow-italian
}

pub fn ci_no_verdict_note() -> String {
    "CI senza verdetto sulla consegna: la card resta in review e atterra da sola appena la CI dà un esito verde. Per fondere comunque, usa «Landa comunque» sulla card: «Approva comunque» chiude senza fondere.".into() // allow-italian
}

pub fn ci_no_verdict_land_note() -> String {
    "CI senza verdetto sulla consegna: il land aspetta che risponda. Una CI guasta non vale come verde, quindi niente è stato fuso; la decisione di atterrare è tenuta e la card atterra da sola appena la CI dà un esito verde. Per fondere comunque, usa «Landa comunque» sulla card.".into() // allow-italian
}

pub fn already_on_main_note() -> String {
    "Già su main: la card si chiude senza rimisurare la barra.".into() // allow-italian
}

pub fn realigned_measured_note(measured_commit: bool) -> String {
    if measured_commit {
        "I check (comandi locali e righe CI) hanno misurato la consegna, non la fusione che sta atterrando: nessuno li ha rimisurati su quest'ultima.".into() // allow-italian
    } else {
        "I check hanno misurato la consegna, non la fusione che sta atterrando: nessuno li ha rimisurati su quest'ultima.".into() // allow-italian
    }
}

pub fn stale_checks_note(measured: bool) -> String {
    let which = if measured { "una versione precedente" } else { "nessuna versione" }; // allow-italian
    format!("L'approvazione aspetta ancora un verdetto sulla consegna: la barra ha misurato {which}, la consegna è cambiata dopo. Resta in review finché le due coincidono.") // allow-italian
}

pub fn auto_landed_note() -> String {
    "Atterrata da sola: la barra della board è verde per intero sulla consegna, niente richiede una persona e la card non fa domande. Si chiude solo a merge confermato su main; se il ramo si è mosso o è rimasto indietro non lo tocco e resta in review.".into() // allow-italian
}

pub fn added_after_delivery_note(n: f64) -> String {
    let one = n == 1.0;
    let (added, publish, and) = if one { ("aggiunto", "lo pubblico", "e lui") } else { ("aggiunti", "li pubblico", "e loro") }; // allow-italian
    format!("il ramo porta {} commit {added} DOPO la consegna approvata: {publish} anch{and}", topics_server_core::js::number(n)) // allow-italian
}

pub fn delivery_not_on_branch_note() -> String {
    "la consegna approvata non è più raggiungibile dal ramo (ribasato o riscritto dopo la consegna): pubblico la punta del ramo, che può non essere ciò che hai approvato".into() // allow-italian
}

pub fn session_changed_note() -> String {
    "Sessione cambiata: l'agente che lavora su questa card è un altro.".into() // allow-italian
}

/// A skipped check: its name alone, or with why.
pub enum Skipped<'a> {
    Name(&'a str),
    Why { name: &'a str, why: &'a str },
}

pub fn checks_summary_green(skipped: &[Skipped<'_>]) -> String {
    let items: Vec<String> = skipped
        .iter()
        .map(|s| match s {
            Skipped::Name(name) => format!("{name}, nessun commit proprio"), // allow-italian
            Skipped::Why { name, why } => format!("{name}, {why}"),
        })
        .collect();
    if items.is_empty() {
        "Checks pre-review verdi.".into() // allow-italian
    } else {
        format!("Checks pre-review verdi (saltati: {}).", items.join("; ")) // allow-italian
    }
}

pub fn node_base_missing_reason() -> String {
    "il punto di partenza della consegna non è in questo checkout, nemmeno dopo aver aggiornato da origin: il pacchetto del nodo contiene solo il lavoro successivo, quindi non si applica. Aggiorna questo repo e riprova.".into() // allow-italian
}

pub fn node_branch_create_failed_reason() -> String {
    "non sono riuscito a creare il ramo della consegna in questo checkout".into() // allow-italian
}

/// The note a card gets when its agent declares an external wait.
pub fn wait_note(said: Option<&str>, minutes: f64, streak: f64) -> String {
    let start = match said.filter(|s| !s.is_empty()) {
        Some(said) => format!("In attesa: {said}. "), // allow-italian
        None => "In attesa di una condizione esterna. ".into(), // allow-italian
    };
    let end = if streak > 1.0 { format!(" (attesa {}).", topics_server_core::js::number(streak)) } else { ".".into() }; // allow-italian
    format!("{start}Rilascio lo slot, il task torna in coda e riprovo tra circa {} min{end}", topics_server_core::js::number(minutes)) // allow-italian
}

/// The note when repeated waits hit the cap.
pub fn waited_out_note(streak: f64, serie_ms: f64, said: Option<&str>) -> String {
    let number = topics_server_core::js::number;
    let hours = round(serie_ms / 3_600_000.0);
    let minutes = round(serie_ms / 60_000.0);
    let how_long = if serie_ms >= 3_600_000.0 {
        format!("da circa {} {}", number(hours), if hours == 1.0 { "ora" } else { "ore" }) // allow-italian
    } else if minutes >= 1.0 {
        format!("da {} {}", number(minutes), if minutes == 1.0 { "minuto" } else { "minuti" }) // allow-italian
    } else {
        "da meno di un minuto".into() // allow-italian
    };
    let why = match said.filter(|s| !s.is_empty()) {
        Some(said) => format!(": {said}."),
        None => ".".into(),
    };
    let what = if streak == 1.0 { "attesa" } else { "attese" }; // allow-italian
    format!("Sono {} {what} di fila per la stessa ragione, {how_long}{why} La condizione non sta arrivando da sola, quindi la decisione torna a te. Rimetti il task in Todo per farlo riprovare, oppure sistema ciò che sta aspettando.", number(streak)) // allow-italian
}
