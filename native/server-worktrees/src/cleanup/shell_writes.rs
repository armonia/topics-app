//! What a shell command writes, as far as its own words say it. It reads no
//! file and runs nothing. A program nobody here knows, a script, a path built
//! while the command runs: none of them is a write, since whoever asks would
//! otherwise take for the writer of a folder somebody who only looked into it.

use std::collections::HashMap;

/// Stands in a word for what only running the command would tell.
const UNKNOWN: char = '\0';
/// Stands for `*`, `?` or `[`: files that are there already, so nothing to write.
const ANY: char = '\u{1}';

#[derive(Debug, PartialEq)]
enum Token {
    Word(String),
    /// Ends a command: `;`, `&&`, `|`, a new line.
    End,
    Open,
    Close,
    /// `>` and its kin: the next word is written.
    Into,
    /// The next word is read, or names a here-document.
    From,
}

/// `~` opened.
pub(super) fn at_home(path: &str, home: &str) -> String {
    match path.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{home}{rest}"),
        _ => path.to_string(),
    }
}

/// `C:/` and `C:\`.
fn on_a_drive(path: &str) -> bool {
    matches!(path.as_bytes(), [letter, b':', b'/' | b'\\', ..] if letter.is_ascii_alphabetic())
}

/// The absolute paths `command` writes, each up to the first part that is not known.
pub(super) fn written_by(command: &str, cwd: Option<&str>, home: &str) -> Vec<String> {
    let vars = HashMap::from([("HOME".to_string(), home.to_string())]);
    let mut shell = Shell { home, vars, cwd: cwd.map(|dir| at_home(dir, home)), outer: Vec::new(), out: Vec::new() };
    let mut words = Vec::new();
    let mut targets = Vec::new();
    let mut lexer = Lexer { text: command.chars().collect(), at: 0, heredocs: Vec::new() };
    let mut next_is = None;
    while let Some(token) = lexer.next(&shell.vars) {
        match token {
            Token::Word(word) => match next_is.take() {
                Some(Token::Into) => targets.push(word),
                Some(_) => {}
                None => words.push(word),
            },
            Token::Into | Token::From => next_is = Some(token),
            Token::End | Token::Open | Token::Close => {
                next_is = None;
                shell.run(&std::mem::take(&mut words), &std::mem::take(&mut targets));
                match token {
                    Token::Open => shell.outer.push(shell.cwd.clone()),
                    // One without its opening belongs to a `case`.
                    Token::Close => shell.cwd = shell.outer.pop().unwrap_or(shell.cwd.take()),
                    _ => {}
                }
            }
        }
    }
    shell.run(&words, &targets);
    shell.out
}

struct Lexer {
    text: Vec<char>,
    at: usize,
    heredocs: Vec<String>,
}

impl Lexer {
    fn peek(&self, ahead: usize) -> Option<char> {
        self.text.get(self.at + ahead).copied()
    }

    fn next(&mut self, vars: &HashMap<String, String>) -> Option<Token> {
        loop {
            match self.peek(0)? {
                '\\' if self.peek(1) == Some('\n') => self.at += 2,
                ' ' | '\t' | '\r' => self.at += 1,
                '#' => self.skip_line(),
                '\n' => {
                    self.at += 1;
                    self.skip_heredocs();
                    return Some(Token::End);
                }
                '(' => return self.take(1, Token::Open),
                ')' => return self.take(1, Token::Close),
                '<' if self.peek(1) == Some('<') && self.peek(2) != Some('<') => {
                    self.at += if self.peek(2) == Some('-') { 3 } else { 2 };
                    while matches!(self.peek(0), Some(' ' | '\t')) {
                        self.at += 1;
                    }
                    let end = self.word(vars);
                    self.heredocs.push(end);
                }
                '<' => {
                    let mark = self.text[self.at..].iter().take_while(|c| **c == '<').count();
                    return self.take(mark, Token::From);
                }
                '>' => return Some(self.redirect()),
                '&' if self.peek(1) == Some('>') => {
                    self.at += 1;
                    return Some(self.redirect());
                }
                ';' | '|' | '&' => return self.take(1, Token::End),
                // `2>`: the number belongs to the sign.
                c if c.is_ascii_digit() && self.peek(1) == Some('>') => self.at += 1,
                _ => return Some(Token::Word(self.word(vars))),
            }
        }
    }

    fn take(&mut self, count: usize, token: Token) -> Option<Token> {
        self.at += count;
        Some(token)
    }

    fn redirect(&mut self) -> Token {
        while matches!(self.peek(0), Some('>' | '|')) {
            self.at += 1;
        }
        // `>&2` goes where another one already goes.
        if self.peek(0) == Some('&') {
            self.at += 1;
            return Token::From;
        }
        Token::Into
    }

    fn skip_line(&mut self) {
        while self.peek(0).is_some_and(|c| c != '\n') {
            self.at += 1;
        }
    }

    /// The text of a here-document is somebody's input, not a command.
    fn skip_heredocs(&mut self) {
        for end in std::mem::take(&mut self.heredocs) {
            while self.at < self.text.len() {
                let from = self.at;
                self.skip_line();
                let line: String = self.text[from..self.at].iter().collect();
                self.at += 1;
                if line.trim() == end {
                    break;
                }
            }
        }
    }

    fn word(&mut self, vars: &HashMap<String, String>) -> String {
        let mut out = String::new();
        let mut quote = None;
        while let Some(c) = self.peek(0) {
            match (quote, c) {
                (None, ' ' | '\t' | '\r' | '\n' | ';' | '|' | '&' | '<' | '>' | '(' | ')') => break,
                (None, '\'' | '"') => quote = Some(c),
                (Some(open), _) if c == open => quote = None,
                (Some('"'), '\\') if !matches!(self.peek(1), Some('$' | '`' | '"' | '\\' | '\n')) => out.push(c),
                // The shells of Windows do not quote with it.
                (None, '\\') if out.as_bytes().get(1) == Some(&b':') => out.push(c),
                (None | Some('"'), '\\') => {
                    self.at += 1;
                    out.extend(self.peek(0));
                }
                (None | Some('"'), '$') => {
                    self.at += 1;
                    out.push_str(&self.variable(vars));
                    continue;
                }
                (None | Some('"'), '`') => {
                    self.at += 1;
                    while self.peek(0).is_some_and(|c| c != '`') {
                        self.at += 1;
                    }
                    out.push(UNKNOWN);
                }
                (None, '*' | '?' | '[') => out.push(ANY),
                (None, '{') => out.push(UNKNOWN),
                _ => out.push(c),
            }
            self.at += 1;
        }
        out
    }

    /// After the `$`: the value when this command gave it one.
    fn variable(&mut self, vars: &HashMap<String, String>) -> String {
        let unknown = UNKNOWN.to_string();
        match self.peek(0) {
            Some(open @ ('(' | '{')) => {
                let from = self.at + 1;
                let close = if open == '(' { ')' } else { '}' };
                let mut depth = 0;
                while let Some(c) = self.peek(0) {
                    self.at += 1;
                    depth += i32::from(c == open) - i32::from(c == close);
                    if depth == 0 {
                        break;
                    }
                }
                let name: String = self.text[from..self.at.saturating_sub(1).max(from)].iter().collect();
                if open == '{' { vars.get(&name).cloned().unwrap_or(unknown) } else { unknown }
            }
            Some(c) if c.is_ascii_alphabetic() || c == '_' => {
                let mut name = String::new();
                while let Some(c) = self.peek(0).filter(|c| c.is_ascii_alphanumeric() || *c == '_') {
                    name.push(c);
                    self.at += 1;
                }
                vars.get(&name).cloned().unwrap_or(unknown)
            }
            _ => {
                self.at += 1;
                unknown
            }
        }
    }
}

struct Shell<'a> {
    home: &'a str,
    vars: HashMap<String, String>,
    /// `None` once it went where nobody can tell.
    cwd: Option<String>,
    outer: Vec<Option<String>>,
    out: Vec<String>,
}

/// Words that come before a command, and how many of theirs follow them.
const BEFORE: [(&str, usize); 17] = [
    ("do", 0), ("then", 0), ("else", 0), ("if", 0), ("elif", 0), ("while", 0), ("until", 0), ("!", 0), ("{", 0), ("\0", 0), ("time", 0),
    ("nohup", 0), ("command", 0), ("exec", 0), ("env", 0), ("sudo", 0), ("timeout", 1),
];

impl Shell<'_> {
    fn assign(&mut self, word: &str) -> bool {
        let Some((name, value)) = word.split_once('=') else { return false };
        let named = name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
        if named {
            let value = at_home(value, self.home);
            self.vars.insert(name.to_string(), value);
        }
        named
    }

    /// The whole path, up to its last known folder when a part of it is not known.
    fn path(&self, word: &str) -> Option<String> {
        let word = at_home(word, self.home).replace('\\', "/");
        let whole = if word.starts_with('/') || on_a_drive(&word) { word } else { format!("{}/{word}", self.cwd.as_ref()?) };
        let known = whole.split(UNKNOWN).next().unwrap_or_default();
        let known = if known.len() == whole.len() { known } else { &known[..known.rfind('/')? + 1] };
        let mut parts: Vec<&str> = Vec::new();
        for part in known.split('/') {
            match part {
                "" | "." => {}
                ".." => drop(parts.pop()),
                _ => parts.push(part),
            }
        }
        let end = if known.ends_with('/') { "/" } else { "" };
        let start = if whole.starts_with('/') { "/" } else { "" };
        Some(format!("{start}{}{end}", parts.join("/")))
    }

    fn write(&mut self, word: &str) {
        if !word.contains(ANY) {
            self.out.extend(self.path(word));
        }
    }

    fn run(&mut self, words: &[String], targets: &[String]) {
        for target in targets {
            self.write(target);
        }
        let mut words = words;
        loop {
            let Some(first) = words.first() else { return };
            if self.assign(first) {
                words = &words[1..];
            } else if first == "nice" || first == "ionice" {
                words = &words[1..];
                while words.first().is_some_and(|w| w.starts_with('-') || w.chars().all(|c| c.is_ascii_digit())) {
                    words = &words[1..];
                }
            } else if let Some((_, own)) = BEFORE.iter().find(|(name, _)| name == first) {
                words = &words[1..];
                while words.first().is_some_and(|w| w.starts_with('-')) {
                    words = &words[1..];
                }
                words = words.get(*own..).unwrap_or_default();
            } else {
                break;
            }
        }
        let name = words[0].rsplit('/').next().unwrap_or_default();
        let args = &words[1..];
        let plain: Vec<&String> = args.iter().filter(|a| !a.starts_with('-')).collect();
        // The value of an option: `--name value`, `--name=value`, or `-n value` with other
        // letters before the `n`.
        let value = |names: &[&str]| {
            let found = args.iter().enumerate().find_map(|(at, arg)| {
                let (option, joined) = arg.split_once('=').map_or((arg.as_str(), None), |(o, v)| (o, Some(v.to_string())));
                let short = |name: &str| name.len() == 2 && option.starts_with('-') && !option.starts_with("--") && option.ends_with(&name[1..]);
                names.iter().any(|name| *name == option || short(name)).then(|| joined.or_else(|| args.get(at + 1).cloned())).flatten()
            });
            found.filter(|value| !value.starts_with('-'))
        };
        // `-i`, `-pi`, `-Ei.bak`; not the `i` of `-Mstrict`.
        let in_place = || args.iter().any(|a| a.strip_prefix('-').is_some_and(|o| o.trim_start_matches(|c: char| "0123456789pnalrsEw".contains(c)).starts_with('i')));
        // The output of a converter is its very last word: not `-`, `info:` or what follows `-i`.
        let last = || args.last().filter(|w| !w.starts_with('-') && !w.contains(':') && args.len() > 1 && args[args.len() - 2] != "-i").cloned();
        let looks_a_file = |w: &String| w.contains(['/', '.', '\\']);
        if args.iter().any(|a| a == "--dry-run") {
            return;
        }
        let into: Vec<String> = match name {
            "cd" | "pushd" => {
                self.cwd = match plain.first() {
                    Some(to) if !to.contains(UNKNOWN) => self.path(to),
                    _ => None,
                };
                return;
            }
            "export" | "local" | "declare" | "readonly" | "typeset" => {
                for a in args {
                    self.assign(a);
                }
                return;
            }
            // Its name takes a new value at every round.
            "for" | "read" | "select" => {
                plain.iter().for_each(|n| drop(self.vars.remove(n.as_str())));
                return;
            }
            "mkdir" | "touch" | "tee" => plain.into_iter().cloned().collect(),
            "cp" | "mv" | "ln" | "install" if value(&["-t", "--target-directory"]).is_some() => value(&["-t", "--target-directory"]).into_iter().collect(),
            // `host:path` is on another machine.
            "cp" | "mv" | "ln" | "install" | "ditto" | "rsync" | "scp" if plain.len() > 1 => {
                let far = |w: &str| !on_a_drive(w) && w.split('/').next().is_some_and(|first| first.contains(':'));
                plain.last().filter(|w| !far(w)).into_iter().map(|w| (*w).clone()).collect()
            }
            "magick" if args.first().is_some_and(|a| a == "identify") => Vec::new(),
            "magick" | "convert" | "montage" | "composite" | "ffmpeg" => last().into_iter().collect(),
            "screencapture" => args.last().filter(|w| !w.starts_with('-')).cloned().into_iter().collect(),
            "sed" | "perl" if in_place() => last().into_iter().collect(),
            "curl" | "cwebp" | "dwebp" | "avifenc" | "gifski" | "pngquant" | "yt-dlp" | "sort" => value(&["-o", "--output", "--output-dir"]).into_iter().collect(),
            "wget" => value(&["-O", "-P", "--output-document", "--directory-prefix"]).into_iter().collect(),
            "unzip" => value(&["-d"]).into_iter().collect(),
            "tar" if args.first().is_some_and(|f| f.trim_start_matches('-').starts_with('x')) => value(&["-C"]).into_iter().collect(),
            _ => value(&["--out", "--output", "--outfile", "--out-dir", "--outdir", "--output-dir"]).filter(looks_a_file).into_iter().collect(),
        };
        for word in into {
            self.write(&word);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each command, and what it writes: shapes agents really use.
    #[test]
    fn a_write_is_what_the_words_say_and_everything_else_reads() {
        let cases: [(&str, &[&str]); 30] = [
            ("mkdir -p ~/m/a/{x,y} && cp /tmp/1.png ~/m/b/", &["/h/m/a/", "/h/m/b/"]),
            ("cd /m/a; cat > note.md <<'E'\nmkdir /m/no > /m/no/x\nE\ntouch b", &["/m/a/note.md", "/m/a/b"]),
            ("D=/m/a; for i in 1 2; do nice -n 10 magick $i.png -resize 50% \"$D/f-$i.png\"; done", &["/m/a/"]),
            ("(cd /m/a && echo x > 1); echo y > 2; cd /m/b/../c && ls 2>/dev/null | tee -a log.txt", &["/m/a/1", "/dev/null", "/m/c/log.txt"]),
            ("case $a in 2*) cd /m/a;; esac; echo x >> n", &["/m/a/n"]),
            ("ffmpeg -v error -i /m/a/in.mov -frames:v 1 /m/b/1.png 2>&1 | tail -2", &["/m/b/1.png"]),
            ("sed -i '' 's/a/b/' /m/a/f.svg; sips -Z 200 /m/b/x.png --out /m/c/x.png", &["/m/a/f.svg", "/m/c/x.png"]),
            ("curl -sSo /m/a/x.jpg https://e.x/y; tar xzf a.tgz -C /m/b; timeout 9 rsync -a h:/x /m/c/", &["/m/a/x.jpg", "/m/b", "/m/c/"]),
            ("node shot.mjs --out-dir=/m/a 'x > /m/b'", &["/m/a"]),
            ("cp a \"C:\\Users\\me\\m\\1.png\"; mkdir D:\\m\\a", &["C:/Users/me/m/1.png", "D:/m/a"]),
            // Who only looks.
            ("ls -la /m/a; cat /m/a/x | head; du -sh /m/a/* > /tmp/o", &["/tmp/o"]),
            ("cd /m/a && magick identify *.png | cut -c1-80", &[]),
            ("cd /m/a; convert a.png info:; magick a.png -resize 50% -; magick a.png -format %c histogram:info:-", &[]),
            ("cd /m/a; ffprobe in.mov; ffmpeg -hide_banner -i in.mov; ffmpeg -i in.mov -f null -", &[]),
            ("cp /m/a/x.png /tmp/; rsync -a /m/a/ host:/x; rsync -at /m/a/f /tmp/b; cd /m/a; scp x h:x; wget -qO - u", &["/tmp/", "/tmp/b"]),
            ("cp --dry-run a /m/a; tar -cf - -C /m/a . | wc -c; tar -cf index.tar -C /m/a .", &[]),
            ("cd /m/a; aws s3 ls --output table; grep -no x f; sed -n 1,3p f; perl -Mstrict -e 1 f", &[]),
            ("echo 'mkdir /m/a'; # > /m/a/x", &[]),
            // What nobody here can read.
            ("cd /m/a && ./render.sh all", &[]),
            ("cd /m/a; python3 - <<'E'\nopen('x','w')\nE", &[]),
            ("bash -c 'cp a /m/a'; ssh h 'cat > /m/a/x'", &[]),
            ("mkdir shots; echo x > y", &[]),
            ("cd $(mktemp -d) && touch x; cd \"$W\" && touch y", &[]),
            ("D=/m/a cp x $D/y; rmdir /m/a/old; cp x $(ls -d /m/a)", &[]),
            ("echo x 2>&1 >&2", &[]),
            ("cp x", &[]),
            ("mkdir", &[]),
            ("echo 'never closed", &[]),
            ("", &[]),
            ("> ", &[]),
        ];
        for (command, wrote) in cases {
            assert_eq!(written_by(command, None, "/h"), wrote, "{command}");
        }
        assert_eq!(written_by("touch x ../y", Some("~/m/a"), "/h"), ["/h/m/a/x", "/h/m/y"]);
    }
}
