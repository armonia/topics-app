//! PROVISIONAL: `scripts/mail-adapters/lib/address.ts` belongs to the inbox area. These carry
//! the same names, to be replaced by its functions when the areas are merged.

use super::js::{is_js_space, trim};

fn is_address(s: &str) -> bool {
    let bad = |c: char| is_js_space(c) || "@<>(),;:\"".contains(c);
    match s.split_once('@') {
        Some((local, domain)) => !local.is_empty() && !domain.is_empty() && !local.chars().any(bad) && !domain.chars().any(bad),
        None => false,
    }
}

/// The header without comments and quoted strings; `None` when one is left open.
fn without_comments_and_quotes(value: &str) -> Option<String> {
    let mut out = String::new();
    let (mut depth, mut quoted) = (0usize, false);
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        if ch == '\\' && (quoted || depth > 0) {
            chars.next();
            continue;
        }
        if quoted {
            if ch == '"' {
                quoted = false;
                out.push(' ');
            }
            continue;
        }
        if depth > 0 {
            if ch == '(' {
                depth += 1;
            } else if ch == ')' {
                depth -= 1;
                if depth == 0 {
                    out.push(' ');
                }
            }
            continue;
        }
        match ch {
            '"' => quoted = true,
            '(' => depth = 1,
            ')' => return None,
            _ => out.push(ch),
        }
    }
    (!quoted && depth == 0).then_some(out)
}

fn one(part: &str) -> Option<String> {
    let text = trim(part);
    let angle = text.strip_suffix('>').and_then(|head| head.split_once('<')).map(|(_, inner)| inner);
    let inner = angle.filter(|a| !a.is_empty() && !a.contains(['<', '>']));
    let address = trim(inner.unwrap_or(text)).to_lowercase();
    is_address(&address).then_some(address)
}

pub fn sender_address_of(value: &str) -> String {
    let Some(bare) = without_comments_and_quotes(value) else { return String::new() };
    let parts: Vec<&str> = bare.split(',').filter(|p| !trim(p).is_empty()).collect();
    match parts.as_slice() {
        [only] => one(only).unwrap_or_default(),
        _ => String::new(),
    }
}

/// `domainOf`: "" when the address has none.
pub fn domain_of(address: &str) -> String {
    address.rfind('@').map(|at| trim(&address[at + 1..]).to_lowercase()).unwrap_or_default()
}
