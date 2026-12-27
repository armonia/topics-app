//! The card a delivery without code says it repeats (`duplicateSaid` of
//! `server/services/reconciler-topics-nocode.ts`).

use super::js::{self, pattern};

// The agent saying its card repeats another one, by id.
pattern!(DUPLICATE_OF, format!(
    r"(?i)^[{s}*_>#-]*(?:(?:(?:this|questa)(?:[{s}]+(?:card|consegna|delivery))?|card|la[{s}]+card)[{s}]+)?(?:(?:è|e'|is|it['’]s|it[{s}]+is)[{s}]+)?(?:(?:un|il|an?|the)[{s}]+)?(?:doppione|duplicat[oa]|duplicate)[{s}]+(?:di|della|del|of)[{s}]+(?:(?:la[{s}]+)?card[{s}]+)?`?([0-9a-f]{{8}}(?:-[0-9a-f]{{4}}){{0,3}}(?:-[0-9a-f]{{12}})?)", // allow-italian: matches the agent's words
    s = js::SPACE
));
pattern!(ON_DUPLICATES, "(?i)doppion|duplicat"); // allow-italian: matches the agent's words
// A denial, a doubt or a second thought, wherever it stands in the message: one of them and a person decides.
pattern!(TAKES_BACK, concat!(
    r"(?i)(?:^|[^\p{L}\p{N}])(?:non|not|no|n[eé]|nemmeno|neanche|neppure|never|cannot|nessun[oa]?|ma|però|tuttavia|invece|anzi|but|however|although|though|instead|actually", // allow-italian: matches the agent's words
    r"|forse|credo|penso|probabilmente|sembra(?:va)?|pare(?:va)?|maybe|perhaps|probably|might|seems?|seemed|esclud\p{L}*|smentisc\p{L}*|sbagliat\p{L}*|falso|wrong|mistaken)(?:[^\p{L}\p{N}]|$)", // allow-italian: matches the agent's words
    r"|n['’]t(?:\P{L}|$)"
));
pattern!(SENTENCE, r"[^.!?;\n]+[.!?;]?");

/// The card the agent's latest message on the subject calls this one a copy of:
/// said outright, and taken back nowhere in it. `agent_lines` oldest first.
pub fn duplicate_said(agent_lines: &[&str]) -> Option<String> {
    let content = agent_lines.iter().rev().find(|line| ON_DUPLICATES.is_match(line))?;
    if TAKES_BACK.is_match(content) {
        return None;
    }
    SENTENCE
        .find_iter(content)
        .map(|sentence| sentence.as_str())
        .filter(|sentence| !sentence.ends_with('?'))
        .find_map(|sentence| DUPLICATE_OF.captures(sentence).map(|found| found[1].to_string()))
}

#[cfg(test)]
mod tests {
    use super::duplicate_said;

    const ID: &str = "0a1b2c3d";

    /// The sentences of `tests/unit/reconciler-closures.test.ts`.
    #[test]
    fn a_duplicate_is_read_when_said_outright() {
        let whole = "0a1b2c3d-1111-2222-3333-0123456789ab";
        for said in [
            format!("Doppione di {ID}: niente da fare."),                // allow-italian: the agent's words
            format!("È un doppione della card {ID}."),                    // allow-italian: the agent's words
            format!("This is a duplicate of card {ID}."),
            format!("duplicate of {ID}"),
        ] {
            assert_eq!(duplicate_said(&[&said]).as_deref(), Some(ID), "{said}");
        }
        let bold = format!("Verificato.\n**Card doppione di `{whole}`**"); // allow-italian: the agent's words
        assert_eq!(duplicate_said(&[&bold]).as_deref(), Some(whole));
    }

    #[test]
    fn a_denial_a_question_or_a_second_thought_is_no_duplicate() {
        for said in [
            format!("Sembrava un doppione della card {ID}, ma mancava il caso vuoto."), // allow-italian: the agent's words
            format!("È un doppione della card {ID}? No, tocca un'altra pagina."),       // allow-italian: the agent's words
            format!("Escludo che sia un doppione della card {ID}."),                     // allow-italian: the agent's words
            format!("È un doppione della card {ID}?"),                                   // allow-italian: the agent's words
            format!("Ho cercato un doppione della card {ID}."),                          // allow-italian: the agent's words
            format!("Doppione della card {ID}. Anzi, lo escludo."),                      // allow-italian: the agent's words
            format!("This is a duplicate of {ID}, but it covers one case more."),
            format!("Non è un doppione della card {ID}."), // allow-italian: the agent's words
            format!("This isn't a duplicate of {ID}."),
            format!("No, not a duplicate of card {ID}"),
        ] {
            assert_eq!(duplicate_said(&[&said]), None, "{said}");
        }
        // The latest word on the subject is the one that counts.
        let (first, then) = (format!("Doppione di {ID}."), format!("Ho riletto: non è un doppione di {ID}.")); // allow-italian: the agent's words
        assert_eq!(duplicate_said(&[&first, &then]), None);
        assert_eq!(duplicate_said(&[&first, "done"]).as_deref(), Some(ID));
    }
}
