// Cosa fare di un messaggio in uscita: porta group-guard (NO_REPLY, narrazione inglese) ed errori-italiano di OpenClaw.

use regex::Regex;
use std::sync::LazyLock;

#[derive(Debug, PartialEq)]
pub enum Verdict {
    Pass(String),
    Change(String),
    Cancel(&'static str),
}

const EN: &[&str] = &[
    "the", "an", "is", "it", "would", "have", "has", "been", "fixing", "fix", "let", "me", "i'll", "i'm", "we", "already",
    "nothing", "new", "for", "this", "that", "will", "now", "good", "catch", "read", "check", "looking", "should", "need",
];
const IT: &[&str] = &[
    "il", "lo", "la", "le", "gli", "che", "di", "è", "e", "non", "per", "un", "una", "ho", "hai", "sono", "da", "del", "della",
    "al", "alla", "con", "su", "ma", "se", "ti", "mi", "ci", "si",
];

static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[a-zàèéìòù']+").unwrap());
// parole col trattino («non-zero», «per-request») sono inglesi anche se un pezzo somiglia all'italiano
static HYPHENATED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)[a-zàèéìòù']+(?:-[a-zàèéìòù']+)+").unwrap());
static NO_REPLY_END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(^|\s)NO_REPLY$").unwrap());
static SILENCE: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"^↪️ Model Fallback",
        r"^↪️ Retried on",
        r"^⚠️ Memory maintenance temporarily failed",
        r"^⚠️ Continuing with bounded recent context",
        r"^⚠️ The background check did not complete",
        r"^I finished the turn, but it did not produce a visible reply",
    ]
    .iter()
    .map(|p| Regex::new(p).unwrap())
    .collect()
});
static NO_RETRY: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    vec![
        (Regex::new(r"(?i)billing|credit balance").unwrap(), "❌ Non riesco a rispondere: il servizio AI segnala credito finito."),
        (
            Regex::new(r"(?i)sign-in|isn't set up|authentication|invalid (api )?token|OAuth").unwrap(),
            "❌ Non riesco a rispondere: il login del modello è scaduto.",
        ),
        (
            Regex::new(r"(?i)Context overflow|exceeds its per-request limit|prompt too large").unwrap(),
            "❌ Non riesco a rispondere: la conversazione è diventata troppo lunga.",
        ),
    ]
});
// «API error 402», «API 429», «API Error: 400»: the model API answered with a 4xx, the account or the request, not the moment
static API_4XX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\bAPI(?: error)?:? ?4\d\d\b").unwrap());

/// The line to say for a refusal that does not pass by waiting (billing, sign-in, context too large), if the text is one.
pub fn refusal_line(why: &str) -> Option<&'static str> {
    NO_RETRY.iter().find(|(r, _)| r.is_match(why)).map(|(_, m)| *m)
}

/// The provider refused the request itself: any 4xx of the model API, or one of the refusals of `NO_RETRY`. Retrying the
/// same engine gets the same answer, so it is never a passing failure (08/12: «API error 402 … Billing verification failed»
/// was retried three times with «Riprendo da solo» in a client thread). The one classifier for the turn retries
/// (`engine::passing_failure`) and for the outgoing translation (`decide`).
pub fn refused_by_provider(why: &str) -> bool {
    API_4XX.is_match(why) || refusal_line(why).is_some()
}

static ENGLISH_ERROR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(⚠️|LLM (request|streaming))").unwrap());
static ENGLISH_HINT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(try again|Please|couldn't|could not|failed|error|unable)\b").unwrap());
static OPENING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)^(.*?)\n\s*\n(.+)$").unwrap());

fn words(s: &str) -> Vec<String> {
    let low = s.to_lowercase();
    WORD.find_iter(&low).map(|m| m.as_str().to_string()).collect()
}

fn count(w: &[String], set: &[&str]) -> usize {
    w.iter().filter(|x| set.contains(&x.as_str())).count()
}

pub fn is_english(text: &str) -> bool {
    let w = words(text);
    if w.len() < 3 || count(&w, IT) > 0 {
        return false;
    }
    count(&w, EN) >= 2
}

pub fn is_italian(text: &str) -> bool {
    let w = words(text);
    let it = count(&w, IT);
    it >= 3 && it > count(&w, EN)
}

fn head(s: &str, chars: usize) -> &str {
    s.char_indices().nth(chars).map_or(s, |(i, _)| &s[..i])
}

pub fn decide(raw: &str) -> Verdict {
    let t = raw.trim();
    if t.is_empty() {
        return Verdict::Cancel("vuoto");
    }
    if t == "NO_REPLY" || NO_REPLY_END.is_match(t) {
        return Verdict::Cancel("no_reply");
    }
    // NO_REPLY in prima riga è il silenzio scelto dall'agente, anche se sotto scrive una nota per sé: il 26/11 alle 13:01
    // «NO_REPLY» seguito da stato della PR, percorso di un file e id del lavoro è partito nel gruppo di un cliente
    if t.lines().next().is_some_and(|l| l.trim() == "NO_REPLY") {
        return Verdict::Cancel("no_reply");
    }
    if SILENCE.iter().any(|r| r.is_match(t)) {
        return Verdict::Cancel("avviso_tecnico");
    }
    // un testo italiano che apre con ⚠️ e cita un errore inglese («⚠️ Copia finita, ma 3 file non sono passati: rsync
    // error…») è un esito dell'agente, non un guasto del servizio: tradotto in «Non riesco a rispondere» si perdeva (08/11,
    // verifica del sesto giro). Gli errori del provider sono in inglese e non hanno parole italiane
    if ENGLISH_ERROR.is_match(t) && ENGLISH_HINT.is_match(t) && count(&words(&HYPHENATED.replace_all(t, " ")), IT) < 2 {
        let msg = refusal_line(t).unwrap_or("❌ Non riesco a rispondere ora: riprova tra qualche minuto.");
        return Verdict::Change(msg.to_string());
    }
    match OPENING.captures(t) {
        // si toglie l'apertura solo se il resto è italiano: tagliare un messaggio tutto inglese perde contenuto
        Some(c) if is_english(&c[1]) && is_italian(head(&c[2], 400)) => Verdict::Change(c[2].trim().to_string()),
        None if t.chars().count() <= 300 && is_english(t) => Verdict::Cancel("narrazione_inglese"),
        _ => Verdict::Pass(raw.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_billing_402_is_a_refusal_and_says_so() {
        let why = "Topics: turno chiuso come error: Muse run failed: API error 402 [request_id=x]: Billing verification failed. Billing Issue. (billing_error)";
        assert!(refused_by_provider(why));
        assert_eq!(refusal_line(why), Some("❌ Non riesco a rispondere: il servizio AI segnala credito finito."));
        for w in ["Topics: ⚠️ API 401: token has been revoked", "API Error: 400 {}", "api error 413: too large"] {
            assert!(refused_by_provider(w), "{w}");
        }
        for w in ["Topics: ⚠️ API 529: overloaded", "Topics: HTTP 404 {}", "codice 1", "Switchboard did not answer in 600 s"] {
            assert!(!refused_by_provider(w), "{w}");
        }
    }

    #[test]
    fn hyphenated_english_words_do_not_count_as_italian() {
        let v = decide("⚠️ Command failed with non-zero exit code (per-request limit). Please try again.");
        assert!(matches!(v, Verdict::Change(ref m) if m.starts_with("❌")), "{v:?}");
    }

    #[test]
    fn stops_no_reply_even_after_reasoning() {
        assert_eq!(decide("NO_REPLY"), Verdict::Cancel("no_reply"));
        assert_eq!(decide("Ragiono\nNO_REPLY"), Verdict::Cancel("no_reply"));
        assert!(matches!(decide("il NO_REPLY va nel testo"), Verdict::Pass(_)));
    }

    #[test]
    fn a_no_reply_first_line_stops_the_note_that_follows() {
        assert_eq!(decide("NO_REPLY\n\nLa PR è ancora aperta: ricontrollo alle 14."), Verdict::Cancel("no_reply"));
        assert_eq!(decide("NO_REPLY \nnota per me"), Verdict::Cancel("no_reply"));
        assert!(matches!(decide("Fatto, è online.\n\nNO_REPLY lo uso solo per tacere."), Verdict::Pass(_)));
        assert!(matches!(decide("NO_REPLY_FORZATO è il nome del lavoro"), Verdict::Pass(_)));
    }

    #[test]
    fn drops_english_narration_and_keeps_the_content() {
        assert_eq!(decide("Now let me check this"), Verdict::Cancel("narrazione_inglese"));
        assert_eq!(
            decide("Now let me check this\n\nHo controllato e la fattura non è ancora partita per il cliente"),
            Verdict::Change("Ho controllato e la fattura non è ancora partita per il cliente".into())
        );
        assert!(matches!(decide("Now let me check\n\nThe invoice has been sent for this client"), Verdict::Pass(_)));
    }

    #[test]
    fn translates_technical_errors() {
        match decide("⚠️ The model failed: credit balance too low, please try again") {
            Verdict::Change(t) => assert!(t.contains("credito")),
            v => panic!("{v:?}"),
        }
    }

    #[test]
    fn an_italian_outcome_quoting_an_english_error_is_not_a_service_failure() {
        for t in [
            "⚠️ Copia finita, ma 3 file non sono passati: rsync error: some files/attrs were not transferred (code 23). Ve li elenco qui sotto.",
            "⚠️ Build pronta, ma 2 test failed: li sistemo e vi riscrivo entro sera.",
        ] {
            assert_eq!(decide(t), Verdict::Pass(t.into()));
        }
    }
}
