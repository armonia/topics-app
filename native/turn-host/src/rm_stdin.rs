//! What the rm guard knows about text that travels on stdin (`rm-guard-stdin.ts`):
//! the body of a heredoc, a here-string, and what a plain `echo`, `printf` or
//! `cat` writes to a pipe. It says which text a shell would read; `rm_guard.rs`
//! judges it.

use crate::js_path::basename;
use crate::rm_guard::St;
use crate::rm_words::literal_word;
use crate::rm_opaque::{skeleton, OPAQUE_VARIABLE};
use crate::shell_lexer::{Part, Word};
use crate::shell_parser::{Node, Redirect};
use regex::Regex;
use std::borrow::Cow;
use std::sync::OnceLock;

/// `MAX_FED_TEXT`: a pipe whose groups copy their input twice doubles the text at
/// each step. Past this length (in UTF-16 units, as on the server) it is not kept.
const MAX_FED_TEXT: usize = 128 * 1024;

/// Text on stdin. `known` is false when a piece could not be read: it then stands
/// in `source` as an opaque variable. `too_long` text was dropped: no shell may read it.
#[derive(Clone, Debug)]
pub struct Feed {
    pub source: String,
    pub known: bool,
    pub too_long: bool,
}

impl Feed {
    fn known(source: String) -> Feed {
        Feed { source, known: true, too_long: false }
    }

    /// One piece nobody read.
    fn unknown() -> Feed {
        Feed { source: OPAQUE_VARIABLE.into(), known: false, too_long: false }
    }

    /// The output of a command nobody read: lines of its own.
    fn unknown_output() -> Feed {
        Feed { source: format!("{OPAQUE_VARIABLE}\n"), known: false, too_long: false }
    }
}

/// Whether this operand names the stdin of the command itself.
pub fn names_stdin(operand: &str) -> bool {
    matches!(operand, "-" | "/dev/stdin" | "/dev/fd/0")
}

/// `redirectWords`: the words bash expands in the redirects of any node: each target,
/// and each expansion in the body of an unquoted heredoc. A body expands as inside
/// double quotes, and its plain text is data: only the expansions are handed over.
pub fn redirect_words(redirects: &[Redirect]) -> Vec<Cow<'_, Word>> {
    let mut words = Vec::new();
    for r in redirects {
        words.extend(r.target.as_ref().map(Cow::Borrowed));
        words.extend(r.body.iter().map(|part| {
            let text = part.text().to_string();
            Cow::Owned(Word { value: text.clone(), parts: Some(vec![Part::Double { text: text.clone(), parts: vec![part.clone()] }]), text })
        }));
    }
    words
}

/// Words joined as `echo` joins them, the ones the guard cannot resolve kept as their skeleton.
fn words_feed(words: &[Word], st: &St) -> Feed {
    let mut known = true;
    let texts: Vec<String> = words
        .iter()
        .map(|w| {
            literal_word(w, st).unwrap_or_else(|| {
                known = false;
                skeleton(w)
            })
        })
        .collect();
    Feed { source: texts.join(" "), known, too_long: false }
}

fn join_feeds<'f>(feeds: impl IntoIterator<Item = Cow<'f, Feed>>) -> Feed {
    let mut out = Feed::known(String::new());
    let mut length = 0;
    for feed in feeds {
        length += crate::js_text::js_len(&feed.source);
        out.known &= feed.known;
        out.too_long |= feed.too_long || length > MAX_FED_TEXT;
        // No shell reads text past the limit: the feeds left are not even built.
        if out.too_long {
            out.source.clear();
            break;
        }
        out.source.push_str(&feed.source);
    }
    out
}

/// The text a heredoc or here-string hands over, or none for any other redirect.
fn redirect_feed(r: &Redirect, st: &St) -> Option<Feed> {
    if r.operator == "<<<" {
        return Some(r.target.as_ref().map_or_else(Feed::unknown, |w| words_feed(std::slice::from_ref(w), st)));
    }
    let content = r.content.as_ref().filter(|_| r.operator.starts_with("<<"))?;
    if r.quoted {
        return Some(Feed::known(content.clone()));
    }
    // Unquoted, the shell drops a backslash before `$`, a backtick, a backslash or a line end.
    let mut source = String::with_capacity(content.len());
    let mut chars = content.chars().peekable();
    while let Some(c) = chars.next() {
        match chars.peek() {
            Some('\n') if c == '\\' => {
                chars.next();
            }
            Some(&kept @ ('$' | '`' | '\\')) if c == '\\' => {
                source.push(kept);
                chars.next();
            }
            _ => source.push(c),
        }
    }
    Some(Feed::known(source))
}

/// `redirectFeeds`: what these redirects put on stdin, or none when none of them does it with text written in the command.
pub fn redirect_feeds(redirects: &[Redirect], st: &St) -> Option<Vec<Feed>> {
    let feeds: Vec<Feed> = redirects.iter().filter_map(|r| redirect_feed(r, st)).collect();
    (!feeds.is_empty()).then_some(feeds)
}

/// `decodeEscapes`: the backslash escapes `printf` and `echo -e` read.
fn decode_escapes(text: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?s)\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|([0-7]{1,4})|(.))").unwrap());
    let code = |digits: &str, radix: u32| u32::from_str_radix(digits, radix).ok().and_then(char::from_u32).unwrap_or(char::REPLACEMENT_CHARACTER).to_string();
    re.replace_all(text, |c: &regex::Captures| {
        if let Some(hex) = c.get(1).or_else(|| c.get(2)) {
            return code(hex.as_str(), 16);
        }
        if let Some(octal) = c.get(3) {
            return char::from((u32::from_str_radix(octal.as_str(), 8).unwrap_or(0) & 0xff) as u8).to_string();
        }
        match &c[4] {
            "a" => "\x07".into(),
            "b" => "\x08".into(),
            "e" => "\x1b".into(),
            "f" => "\x0c".into(),
            "n" => "\n".into(),
            "r" => "\r".into(),
            "t" => "\t".into(),
            "v" => "\x0b".into(),
            kept @ ("\"" | "'" | "\\") => kept.into(),
            other => format!("\\{other}"),
        }
    })
    .into_owned()
}

fn echo_feed(args: &[Word], st: &St) -> Feed {
    let mut escapes = false;
    let mut line_end = "\n";
    let mut i = 0;
    while let Some(option) = args.get(i).map(|w| w.value.as_str()).filter(|v| v.len() > 1 && v.starts_with('-') && v[1..].bytes().all(|c| matches!(c, b'n' | b'e' | b'E'))) {
        if option.contains('n') {
            line_end = "";
        }
        if let Some(last) = option.rfind(['e', 'E']) {
            escapes = option.as_bytes()[last] == b'e';
        }
        i += 1;
    }
    let mut feed = words_feed(&args[i..], st);
    if escapes {
        feed.source = decode_escapes(&feed.source);
    }
    feed.source.push_str(line_end);
    feed
}

/// `printf` with `%s`, `%b` and `%%`; any other directive is a piece nobody read.
fn format_feed(args: &[Word], st: &St) -> Feed {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?s)%[-+ #0]*[0-9]*(?:\.[0-9]+)?.|[^%]+|%").unwrap());
    let words = if args.first().is_some_and(|w| w.value == "--") { &args[1..] } else { args };
    let Some(format) = words.first().and_then(|w| literal_word(w, st)).filter(|f| !f.starts_with('-')) else {
        return Feed { known: false, ..words_feed(args, st) };
    };
    let pieces: Vec<&str> = re.find_iter(&format).map(|m| m.as_str()).collect();
    let values: Vec<Feed> = words[1..].iter().map(|w| words_feed(std::slice::from_ref(w), st)).collect();
    let mut out: Vec<Cow<Feed>> = Vec::new();
    let mut used = 0;
    // The format is used again until the arguments are over.
    loop {
        let before = used;
        for piece in &pieces {
            out.push(Cow::Owned(match *piece {
                "%%" => Feed::known("%".into()),
                text if !text.starts_with('%') => Feed::known(decode_escapes(text)),
                directive => {
                    let value = values.get(used).cloned().unwrap_or_else(|| Feed::known(String::new()));
                    used += 1;
                    match directive {
                        "%s" => value,
                        "%b" => Feed { source: decode_escapes(&value.source), ..value },
                        _ => Feed::unknown(),
                    }
                }
            }));
        }
        if used == before || used >= values.len() {
            return join_feeds(out);
        }
    }
}

/// What `cat` and `tee` write: their input, and for `cat` the files it names, which nobody read.
fn copy_feed(name: &str, args: &[Word], input: &[Feed], st: &St) -> Feed {
    let operands: Vec<Option<String>> = if name == "cat" { args.iter().map(|w| literal_word(w, st)).filter(|v| v.as_deref().is_none_or(|v| v == "-" || !v.starts_with('-'))).collect() } else { Vec::new() };
    if operands.is_empty() {
        return if input.is_empty() { Feed::unknown_output() } else { join_feeds(input.iter().map(Cow::Borrowed)) };
    }
    join_feeds(operands.iter().flat_map(|v| {
        if !input.is_empty() && v.as_deref().is_some_and(names_stdin) {
            input.iter().map(Cow::Borrowed).collect()
        } else {
            vec![Cow::Owned(Feed::unknown_output())]
        }
    }))
}

/// Whether stdout goes to a plain file instead of the pipe.
fn leaves_pipe(redirects: &[Redirect], st: &St) -> bool {
    redirects.iter().any(|r| {
        matches!(r.operator, ">" | ">>" | ">|" | "&>" | "&>>")
            && r.fd.unwrap_or(1) == 1
            && !r.named
            && r.target.as_ref().and_then(|w| literal_word(w, st)).is_some_and(|file| !file.starts_with("/dev/"))
    })
}

/// `outputFeed`: what `node` writes on its stdout, `input` being what it reads: `echo`,
/// `printf`, `cat` and `tee`, alone or inside groups, lists, pipes, branches and
/// loops. Whatever else runs there is a piece nobody read.
pub fn output_feed(node: &Node, input: &[Feed], st: &St) -> Feed {
    let all = |nodes: &[&Node]| join_feeds(nodes.iter().map(|n| Cow::Owned(output_feed(n, input, st))));
    match node {
        Node::Command(c) => {
            let Some(name) = c.name.as_ref().filter(|_| !leaves_pipe(&c.redirects, st)) else { return Feed::known(String::new()) };
            let name = literal_word(name, st).unwrap_or_default();
            match basename(&name) {
                "echo" => echo_feed(&c.suffix, st),
                "printf" => format_feed(&c.suffix, st),
                name @ ("cat" | "tee") => {
                    let own = redirect_feeds(&c.redirects, st);
                    copy_feed(name, &c.suffix, own.as_deref().unwrap_or(input), st)
                }
                _ => Feed::unknown_output(),
            }
        }
        Node::Statement { command, redirects } => {
            if leaves_pipe(redirects, st) {
                return Feed::known(String::new());
            }
            let own = redirect_feeds(redirects, st);
            output_feed(command, own.as_deref().unwrap_or(input), st)
        }
        Node::Pipeline(items) => {
            let mut last: Option<Feed> = None;
            for item in items {
                last = Some(output_feed(item, last.as_ref().map_or(input, std::slice::from_ref), st));
            }
            last.or_else(|| input.first().cloned()).unwrap_or_else(Feed::unknown_output)
        }
        Node::AndOr { commands, .. } | Node::List(commands) => all(&commands.iter().collect::<Vec<_>>()),
        Node::Subshell(body) | Node::Brace(body) | Node::For { body, .. } => all(&[body]),
        Node::While { clause, body } => all(&[clause, body]),
        Node::If { clause, then, otherwise } => {
            let mut nodes: Vec<&Node> = vec![&**clause, &**then];
            nodes.extend(otherwise.as_deref());
            all(&nodes)
        }
        Node::Case { items, .. } => all(&items.iter().collect::<Vec<_>>()),
        Node::Body { .. } | Node::Opaque { .. } => Feed::unknown_output(),
    }
}
