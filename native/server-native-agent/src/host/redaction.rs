//! `lib/secret-redaction.ts` (SEC-02): the closed list of shapes that carry a
//! secret, masked before a tool's text is stored or sent back to the model.

use std::borrow::Cow;
use std::sync::LazyLock;

use regex::{Captures, Regex};
use serde_json::Value;

const REDACTED: &str = "[oscurato]"; // allow-italian: literal marker fixed by the SEC-02 spec
const MAX_DEPTH: u32 = 16;

type Replace = fn(&Captures<'_>) -> String;

static RULES: LazyLock<Vec<(Regex, Replace)>> = LazyLock::new(|| {
    let head: Replace = |m| format!("{}{REDACTED}", &m[1]);
    let rules: [(&str, Replace); 6] = [
        (r#"((?-u:\b)sshpass\s+-p\s*)(?:'[^']*'|"[^"]*"|[^\s'"]+)"#, |m| format!("{}'{REDACTED}'", &m[1])),
        (r#"(--(?:password|passwd|pass)(?:=|\s+))(?:'[^']*'|"[^"]*"|[^\s'"]+)"#, head),
        (r#"((?-u:\b)(?:mysql|mysqldump|mysqladmin|mariadb)(?-u:\b)[^\n|;&]*?\s-p)(?:'[^']*'|"[^"]*"|[^\s'"]+)"#, head),
        (r#"(?i)((?-u:\b)Authorization\s*[:=]\s*["']?(?:(?:Bearer|Basic|Token|Digest)\s+)?)[^\s"'\\]+"#, head),
        (r"(-----BEGIN [A-Z ]*PRIVATE KEY-----)[\s\S]*?(?:(-----END [A-Z ]*PRIVATE KEY-----)|$)", |m| {
            format!("{}\n{REDACTED}\n{}", &m[1], m.get(2).map_or("", |g| g.as_str()))
        }),
        (
            r"(?-u:\b)(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{32,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20}|npm_[A-Za-z0-9]{36})(?-u:\b)",
            |_| REDACTED.to_string(),
        ),
    ];
    rules.into_iter().map(|(pattern, replace)| (Regex::new(pattern).expect("a literal pattern"), replace)).collect()
});

pub fn redact_secrets(text: &str) -> String {
    let mut out = Cow::Borrowed(text);
    for (pattern, replace) in RULES.iter() {
        if let Cow::Owned(next) = pattern.replace_all(&out, replace) {
            out = Cow::Owned(next);
        }
    }
    out.into_owned()
}

/// Shapes that only matter in a command line shown as a title: a generic option
/// or assignment would mask too much in the text being worked on.
static COMMAND_LINE_RULES: LazyLock<Vec<(Regex, Replace)>> = LazyLock::new(|| {
    let head: Replace = |m| format!("{}{REDACTED}", &m[1]);
    let rules: [(&str, Replace); 5] = [
        // `--token x`, `--api-key=x`, `--client-secret x`.
        (r#"(?i)(--?[0-9a-z_-]*(?:token|api-?key|access-key|private-key|password|passwd|(?:secret|credential)s?)(?:=|\s+))(?:'[^']*'|"[^"]*"|[^\s'"-][^\s'"]*)"#, head),
        // `NAME=value` as in the environment, and lower-case names saying what they hold.
        (r#"((?:^|[^0-9A-Za-z_-])(?:[A-Z][A-Z0-9_]+|[0-9A-Za-z_-]*(?:[Tt]oken|[Ss]ecret|[Pp]assw(?:or)?d|[Aa]pi[_-]?[Kk]ey)[0-9A-Za-z_-]*)=)(?:'[^']*'|"[^"]*"|[^\s'"&]+)"#, head),
        // The user part of an address: a password after the colon, or a bare token.
        (r#"(?i)((?-u:\b)[a-z][a-z0-9+.-]*://(?:[^\s/:@'"]*:)?)[^\s/@'"]+@"#, |m| format!("{}{REDACTED}@", &m[1])),
        // `curl -u name:password`.
        (r#"((?-u:\b)curl(?-u:\b)[^\n|;&]*?\s(?:-u|--user)(?:\s+|=)?['"]?[^\s:'"]+:)[^\s'"]+"#, head),
        // `X-Api-Key: value`, `Cookie: value`.
        (r#"(?i)((?-u:\b)(?:x-[0-9a-z_-]*(?:key|token|secret)|cookie)\s*:\s*)[^"'\n]+"#, head),
    ];
    rules.into_iter().map(|(pattern, replace)| (Regex::new(pattern).expect("a literal pattern"), replace)).collect()
});

/// A command line safe to show: the stored-output rules plus the shapes a title can carry.
pub fn redact_command_line(text: &str) -> String {
    let mut out = redact_secrets(text);
    for (pattern, replace) in COMMAND_LINE_RULES.iter() {
        if let Cow::Owned(next) = pattern.replace_all(&out, replace) {
            out = next;
        }
    }
    out
}

pub fn redact_deep(value: Value) -> Value {
    fn walk(value: Value, depth: u32) -> Value {
        match value {
            Value::String(s) => Value::String(redact_secrets(&s)),
            v if depth >= MAX_DEPTH => v,
            Value::Array(a) => Value::Array(a.into_iter().map(|v| walk(v, depth + 1)).collect()),
            Value::Object(o) => Value::Object(o.into_iter().map(|(k, v)| (k, walk(v, depth + 1))).collect()),
            v => v,
        }
    }
    walk(value, 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_line_shown_as_a_title_hides_what_it_carries() {
        for (line, shown) in [
            ("x --token abc123 -v", "x --token @ -v"),
            ("x --api-key=abc123", "x --api-key=@"),
            ("x --client-secret 'a b'", "x --client-secret @"),
            ("API_TOKEN=abc123 bun run x", "API_TOKEN=@ bun run x"), // allow-secret: made-up fixture
            ("curl https://h/p?access_token=abc123&n=1", "curl https://h/p?access_token=@&n=1"), // allow-secret: made-up fixture
            ("git clone https://me:abc123@host/r.git", "git clone https://me:@@host/r.git"), // allow-secret: made-up fixture
            ("git clone https://abc123@host/r.git", "git clone https://@@host/r.git"), // allow-secret: made-up fixture
            ("curl -u me:abc123 https://h", "curl -u me:@ https://h"), // allow-secret: made-up fixture
            ("curl -H \"X-Api-Key: abc123\" h", "curl -H \"X-Api-Key: @\" h"), // allow-secret: made-up fixture
        ] {
            // The marker stands as `@` above: it is the first one of each replaced value.
            assert_eq!(redact_command_line(line), shown.replacen('@', REDACTED, 1), "{line}");
        }
        for plain in ["git log -p --max-tokens 5", "sort -u list.txt", "bun test --timeout=5000 https://host/a@b"] {
            assert_eq!(redact_command_line(plain), plain);
        }
    }

    #[test]
    fn each_shape_of_secret_is_masked_and_a_plain_flag_is_not() {
        for (input, secret) in [
            ("sshpass -p 'hunter2' ssh host", "hunter2"),
            ("tool --password=abc123 x", "abc123"),
            ("mysql -u root -pTOPSECRET db", "TOPSECRET"),
            ("Authorization: Bearer abc.def", "abc.def"),
            ("-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----", "MIIE"), // allow-secret: made-up input the redaction must hide
            ("key sk-ant-0123456789012345678901234", "sk-ant-0123456789012345678901234"), // allow-secret: made-up input the redaction must hide
        ] {
            let out = redact_secrets(input);
            assert!(!out.contains(secret) && out.contains(REDACTED), "{input} -> {out}");
        }
        for plain in ["git log -p", "grep -p x", "mysql -p"] {
            assert_eq!(redact_secrets(plain), plain);
        }
    }
}
