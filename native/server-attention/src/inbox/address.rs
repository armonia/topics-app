//! `scripts/mail-adapters/lib/address.ts`: the address in a header, read as RFC 5322 reads it.

use super::js::trim;

/// The header without comments (nested, with escapes) and quoted strings.
fn without_comments_and_quotes(value: &str) -> Option<String> {
    let mut out = String::new();
    let (mut depth, mut quoted) = (0usize, false);
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        if ch == '\\' && (quoted || depth > 0) {
            chars.next();
        } else if quoted {
            if ch == '"' {
                quoted = false;
                out.push(' ');
            }
        } else if depth > 0 {
            if ch == '(' {
                depth += 1;
            } else if ch == ')' {
                depth -= 1;
                if depth == 0 {
                    out.push(' ');
                }
            }
        } else if ch == '"' {
            quoted = true;
        } else if ch == '(' {
            depth = 1;
        } else if ch == ')' {
            return None;
        } else {
            out.push(ch);
        }
    }
    (!quoted && depth == 0).then_some(out)
}

/// `^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+$`, with the spaces of JavaScript.
fn is_address(value: &str) -> bool {
    let clean = |part: &str| !part.is_empty() && part.chars().all(|c| !matches!(c, '@' | '<' | '>' | '(' | ')' | ',' | ';' | ':' | '"') && !(c.is_whitespace() && c != '\u{85}') && c != '\u{feff}');
    value.split_once('@').is_some_and(|(local, domain)| clean(local) && clean(domain))
}

/// One `Name <addr>` or `addr`, lowercased.
fn one(part: &str) -> Option<String> {
    let text = trim(part);
    let angle = text
        .strip_suffix('>')
        .and_then(|head| head.split_once('<'))
        .filter(|(name, inner)| !name.contains('>') && !inner.is_empty() && !inner.contains(['<', '>']))
        .map(|(_, inner)| inner);
    let address = trim(angle.unwrap_or(text)).to_lowercase();
    is_address(&address).then_some(address)
}

/// Every address of a list header; the parts that do not parse are left out.
pub fn addresses_of(value: &str) -> Vec<String> {
    without_comments_and_quotes(value).map(|bare| bare.split(',').filter_map(one).collect()).unwrap_or_default()
}

/// The single address of a `From`; empty when there is none or more than one.
pub fn sender_address_of(value: &str) -> String {
    let Some(bare) = without_comments_and_quotes(value) else { return String::new() };
    let mut parts = bare.split(',').filter(|part| !trim(part).is_empty());
    match (parts.next(), parts.next()) {
        (Some(part), None) => one(part).unwrap_or_default(),
        _ => String::new(),
    }
}

pub fn domain_of(address: &str) -> String {
    address.rfind('@').map(|at| trim(&address[at + 1..]).to_lowercase()).unwrap_or_default()
}
