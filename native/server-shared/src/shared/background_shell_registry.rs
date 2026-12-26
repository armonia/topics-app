//! `shared/background-shell-registry.ts`: the name a background shell has in
//! the process registry.

/// Every UTF-16 code unit outside the allowed set becomes `-`, as the
/// JavaScript replace does (a character above U+FFFF becomes two).
fn sanitize(text: &str, extra: &[char]) -> String {
    let mut out = String::new();
    for c in text.chars() {
        if c.is_ascii_alphanumeric() || extra.contains(&c) {
            out.push(c);
        } else {
            (0..c.len_utf16()).for_each(|_| out.push('-'));
        }
    }
    out
}

pub fn shell_process_key(session_key: &str, shell_id: &str) -> String {
    format!("shell:{}:{}", sanitize(session_key, &['_', '.', ':', '-']), sanitize(shell_id, &['_', '.', '-']))
}

/// The header line of a background shell's log (stored text, kept verbatim).
pub fn background_shell_banner(shell_id: &str) -> String {
    format!("[shell in background dell'agente, id {shell_id}]")
}

pub fn strip_background_shell_banner<'a>(log: &'a str, shell_id: &str) -> &'a str {
    let banner = background_shell_banner(shell_id);
    if log == banner {
        return "";
    }
    log.strip_prefix(&banner).and_then(|rest| rest.strip_prefix('\n')).unwrap_or(log)
}
