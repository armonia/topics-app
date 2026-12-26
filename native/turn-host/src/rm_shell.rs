//! What the rm guard knows about a shell run by name (`bash -c '...'`, `sh -s`):
//! where its options end and where its code comes from. `rm_guard.rs` judges
//! that code.

use crate::rm_guard::{judge_opaque_source, judge_source, judge_stdin, mentions_rm, Reason, St, REASON_UNRESOLVED};
use crate::rm_words::literal_word;
use crate::rm_stdin::names_stdin;
use crate::shell_lexer::Word;

/// `shellOperand`: where a shell's own options end, and what they say about its code.
pub struct ShellOperand {
    pub index: usize,
    /// `-c`: the first operand is the code, else a script file.
    pub inline: bool,
    /// `-s`: the operands are only arguments, the code comes from stdin.
    pub stdin: bool,
}

pub fn shell_operand(args: &[Word], st: &St) -> ShellOperand {
    let mut inline = false;
    let mut stdin = false;
    let mut i = 0;
    while i < args.len() {
        let Some(v) = literal_word(&args[i], st) else { break };
        if v == "--" || v == "-" {
            i += 1;
            break;
        }
        let b = v.as_bytes();
        // `/^[-+]./`: the second character is no line terminator.
        if !((b.first() == Some(&b'-') || b.first() == Some(&b'+')) && v[1..].chars().next().is_some_and(|c| !crate::js_text::is_js_line_terminator(c))) {
            break;
        }
        if v.starts_with("--") {
            if v == "--rcfile" || v == "--init-file" {
                i += 1;
            }
            i += 1;
            continue;
        }
        let letters: &[u8] = if b[0] == b'-' { &b[1..] } else { &[] };
        let has = |letter: u8| letters.iter().take_while(|c| c.is_ascii_alphabetic()).any(|c| *c == letter);
        inline |= has(b'c');
        stdin |= has(b's');
        if v.ends_with('o') || v.ends_with('O') {
            i += 1;
        }
        i += 1;
    }
    ShellOperand { index: i, inline, stdin: stdin && !inline }
}

/// `sh`, `bash` and the like: the code they run is judged, from `-c` or from stdin.
pub fn judge_shell(args: &[Word], st: &St) -> Reason {
    let ShellOperand { index, inline, stdin } = shell_operand(args, st);
    let Some(operand) = args.get(index) else { return judge_stdin(st) };
    let value = literal_word(operand, st);
    if stdin || (!inline && value.as_deref().is_none_or(names_stdin)) {
        if let Some(v) = judge_stdin(st) {
            return Some(v);
        }
    }
    match value {
        None if inline => judge_opaque_source(&[operand], st),
        None => mentions_rm(st.root).then_some(REASON_UNRESOLVED),
        Some(v) if inline => judge_source(&v, st),
        Some(_) => None,
    }
}
