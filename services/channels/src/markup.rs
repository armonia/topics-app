//! Markdown di Claude → formato di WhatsApp (vale anche per Telegram, che senza parse_mode mostra il testo così com'è).
//! WhatsApp conosce *grassetto*, _corsivo_, ~barrato~ e ```codice```: tutto il resto arriva come simboli (03/11).
use regex::Regex;
use std::sync::LazyLock;

static BOLD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\*\*(.+?)\*\*|__(.+?)__").unwrap());
static STRIKE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"~~(.+?)~~").unwrap());
static HEADING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^#{1,6}\s+(.+?)\s*#*$").unwrap());
static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[([^\]]+)\]\((https?://[^)\s]+)\)").unwrap());
static BULLET: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(\s*)[-*+]\s+").unwrap());
static RULE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*([-*_]\s*){3,}$").unwrap());

pub fn whatsapp(text: &str) -> String {
    let mut out = Vec::new();
    let mut code = false;
    for line in text.lines() {
        // dentro un blocco di codice non si tocca niente
        if line.trim_start().starts_with("```") {
            code = !code;
            out.push(line.to_string());
            continue;
        }
        if code {
            out.push(line.to_string());
            continue;
        }
        if RULE.is_match(line) {
            continue;
        }
        let l = HEADING.replace(line, "*$1*");
        let l = BULLET.replace(&l, "$1• ");
        let l = BOLD.replace_all(&l, |c: &regex::Captures| format!("*{}*", c.get(1).or(c.get(2)).unwrap().as_str()));
        let l = STRIKE.replace_all(&l, "~$1~");
        // un link col suo testo: il testo, poi l'indirizzo (WhatsApp lo rende cliccabile)
        let l = LINK.replace_all(&l, |c: &regex::Captures| if &c[1] == &c[2] { c[2].to_string() } else { format!("{} ({})", &c[1], &c[2]) });
        out.push(l.into_owned());
    }
    out.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_markdown_and_leaves_code_alone() {
        let md = "## Esito\n**Fatto**: 3 file, ~~vecchio~~\n- uno\n* due\n---\nVedi [il PR](https://x.y/1)\n```\n**non toccare**\n```";
        assert_eq!(whatsapp(md), "*Esito*\n*Fatto*: 3 file, ~vecchio~\n• uno\n• due\nVedi il PR (https://x.y/1)\n```\n**non toccare**\n```");
    }

    #[test]
    fn plain_text_stays_the_same() {
        assert_eq!(whatsapp("Sì, ci sono. Dimmi pure."), "Sì, ci sono. Dimmi pure.");
        assert_eq!(whatsapp("2 * 3 = 6"), "2 * 3 = 6");
    }
}
