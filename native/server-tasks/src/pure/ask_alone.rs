//! `asksAlone` of `shared/person-wait.ts`: does a text open with a question that can be read alone in a list?
//! Held to the other half by `shared/person-wait.cases.json`.

const MIN_WORDS: usize = 5;

/// The marks of markdown that would hide where a sentence begins or ends (`stripMarkdown` of the client): enough for
/// this answer, not for drawing the text.
fn plain(text: &str) -> String {
    let lines = text.lines().filter(|line| !line.trim_start().starts_with("```")).map(|line| {
        let line = line.trim_start();
        let unmarked = [line.trim_start_matches('#'), line.trim_start_matches(|c: char| c.is_ascii_digit()).trim_start_matches(['.', ')']), line.trim_start_matches(['-', '*', '+', '>'])];
        unmarked.into_iter().find(|rest| rest.len() < line.len() && rest.starts_with(char::is_whitespace)).unwrap_or(line)
    });
    let mut out = lines.collect::<Vec<_>>().join("\n");
    while let Some((from, to)) = out.find("](").and_then(|from| Some((from, from + out[from..].find(')')? + 1))) {
        out.replace_range(from..to, "");
    }
    out.retain(|c| !"*`_~[".contains(c));
    out.trim().to_string()
}

/// Up to a full stop, a «?» or a «!» followed by a space.
fn first_sentence(text: &str) -> &str {
    let mut before = ' ';
    for (at, c) in text.char_indices() {
        if c.is_whitespace() && ".!?".contains(before) {
            return &text[..at];
        }
        before = c;
    }
    text
}

/// A question whose object is a bare pronoun («Lo unisco?», «Shall I merge it?»): nothing without the text around it.
fn bare_object(question: &str) -> bool {
    let said = question.to_lowercase();
    let word = |w: &str| w.chars().take_while(|c| c.is_alphabetic()).collect::<String>();
    let mut words = said.split(' ');
    let (first, second, third, fourth) = (words.next().unwrap_or(""), word(words.next().unwrap_or("")), words.next().unwrap_or(""), word(words.next().unwrap_or("")));
    // The shape of Italian pronouns: «la»/«le» before a word in -o, «lo» where the article would be «il».
    match first {
        "me" | "te" | "ce" | "ve" => matches!(second.as_str(), "lo" | "la" | "li" | "le"), // allow-italian: the shape of Italian pronouns
        "la" | "le" => second.chars().count() > 1 && second.ends_with('o') && !matches!(second.as_str(), "mano" | "foto" | "moto" | "radio"), // allow-italian: articles before a word in -o
        "lo" => {
            let mut letters = second.chars();
            let (a, b) = (letters.next(), letters.next());
            let vowel = |c: Option<char>| c.is_some_and(|c| "aeiou".contains(c));
            let article = matches!(a, None | Some('z' | 'x' | 'y')) || (a == Some('s') && !vowel(b)) || (a == Some('i') && vowel(b)) || second.starts_with("gn") || second.starts_with("ps");
            !article
        }
        "shall" | "should" | "can" | "may" | "do" => second == "i" && matches!(fourth.as_str(), "it" | "them") && third.chars().all(char::is_alphabetic),
        _ => word(first) == "li",
    }
}

pub fn asks_alone(ask: &str) -> bool {
    let said = plain(ask);
    let first = first_sentence(&said);
    first.ends_with('?') && first.split_whitespace().count() >= MIN_WORDS && !bare_object(first)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers HOLD-31
    #[test]
    fn only_a_question_that_opens_the_text_and_stands_by_itself() {
        for ask in [
            "Pubblico i colori nuovi sul sito?", // allow-italian: agents' words
            "**Do I publish the new colours now?** Two pages change.",
            "1. Do I publish the new colours now?",
            "Do I send this reminder to Ada tonight? «Was the server moved? Thank you.»",
            "Do I publish [the new colours](https://example.com) now?",
            "Lo spazio sul disco lo libero togliendo le copie?", // allow-italian: agents' words
            "Le foto nuove vanno anche sul telefono?", // allow-italian: agents' words
        ] {
            assert!(asks_alone(ask), "{ask}");
        }
        for ask in [
            "", "Unisco?", "The copies take 6 GB. Do I delete the old ones now?", "The move is done.",
            "Lo unisco adesso con quello nuovo?", "Le sposto su iCloud togliendole dal disco?", "Li fermo lo stesso, come il resto?", "Te lo mando domani mattina presto?", // allow-italian: agents' words
            "Shall I merge it before the release tonight?",
        ] {
            assert!(!asks_alone(ask), "{ask}");
        }
    }
}
