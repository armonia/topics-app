//! `scripts/lib/decide-yourself.ts`.

use std::sync::LazyLock;

use regex::Regex;

use super::jsx;

fn re(source: &str) -> Regex {
    Regex::new(source).expect("constant pattern")
}

static QUOTED: LazyLock<Regex> = LazyLock::new(|| re("«[^»\n]*»|“[^”\n]*”|\"[^\"\n]*\"|`[^`\n]*`"));
/// `\b` and `\w` are ASCII in the original, hence `(?-u:..)`.
static RESERVED: LazyLock<Regex> = LazyLock::new(|| {
    re(r"(?i)(?-u:\b)(spesa|spend(?-u:\w)*|costo|costa|costare|costi|pagare|pagamento|abbonamento|budget|prezzo|euro|€|\$|cost|pay(?-u:\w)*|price|billing|subscription)(?-u:\b)|[€$]\s?[0-9]|[0-9]\s?(€|\$|eur(?-u:\b))|(?-u:\b)(pubblic(?-u:\w)*|public|publish(?-u:\w)*|pubblicare|deploy(?-u:\w)*|rilasci(?-u:\w)*|release|produzione|production|prod|push(?-u:\w)*|invi(are|o|a)(?-u:\b)|manda(?-u:\w)*|send|email|mail|post(are)?|social|cliente|clienti|customers?)(?-u:\b)|(?-u:\b)(irreversibil(?-u:\w)*|irreversible|cancell(?-u:\w)*|elimin(?-u:\w)*|delete(?-u:\w)*|drop(?-u:\w)*|distrugg(?-u:\w)*|force[- ]push|non si annulla|cannot be undone)(?-u:\b)|(?-u:\b)(person[ae]|persone|dati personali|real people|personal data|utent[ei]|users?|collega|colleghi)(?-u:\b)|(?-u:\b)(login|accesso|password|passkey|2fa|otp|token|credential(?-u:\w)*|credenzial(?-u:\w)*|account|captcha)(?-u:\b)")
});
static ALLOWED: LazyLock<Regex> = LazyLock::new(|| {
    re(r"(?im)(?-u:\b)da decidere(?-u:\b)|(?-u:\b)decisions? needed(?-u:\b)|(?-u:\b)l'ho intes[ao](?-u:\b)|(?-u:\b)ho inteso(?-u:\b)|(?-u:\b)ho capito(?-u:\b)|(?-u:\b)i (read|understood|took)(?-u:\b)|(?-u:\b)ok / ok ma(?-u:\b)|^\s*[0-9]+[.)]\s")
});

/// The question that ends the report when it is a technical choice left to the
/// person, else `None`.
pub fn decide_yourself_question(text: &str) -> Option<String> {
    let unquoted = QUOTED.replace_all(text, "");
    let lines: Vec<&str> = unquoted
        .split('\n')
        .map(|l| jsx::trim(l).trim_end_matches(['*', '_', ' ']))
        .filter(|l| !l.is_empty())
        .collect();
    let last = lines.last()?;
    if !last.ends_with('?') {
        return None;
    }
    if RESERVED.is_match(&lines[lines.len().saturating_sub(3)..].join(" ")) {
        return None;
    }
    if ALLOWED.is_match(&lines[lines.len().saturating_sub(6)..].join("\n")) {
        return None;
    }
    // `split(/(?<=[.!:])\s+/).at(-1)`: what follows the last terminator that has space after it.
    let mut start = 0;
    let mut previous = '\0';
    let mut chars = last.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        if c.is_whitespace() && matches!(previous, '.' | '!' | ':') {
            let mut end = i + c.len_utf8();
            while let Some(&(j, next)) = chars.peek() {
                if !next.is_whitespace() {
                    break;
                }
                end = j + next.len_utf8();
                chars.next();
            }
            start = end;
            previous = ' ';
            continue;
        }
        previous = c;
    }
    Some(last[start..].to_string())
}
