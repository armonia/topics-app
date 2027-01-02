//! The reading half of the shell scanner: a word and its parts (quotes,
//! `$` expansions, backticks, braces, extended globs), as `readWordText` builds them.

use crate::shell_lexer::{decode_ansi_c, is_extglob_prefix, is_id, is_id_start, is_meta, is_special, structured, word_value, Dollar, Dq, Param, Part, Scan, Scanner, Word, MAX_DEPTH};
use crate::shell_lexer::{close_level, exceed, exceeded, nested_script, open_level};

impl<'a> Scanner<'a> {
    pub(crate) fn read_dollar(&mut self) -> Dollar {
        let dollar = self.pos;
        self.pos += 1;
        let lit = |text: &str| Dollar { text: text.to_string(), raw: true, has_expansion: false, part: None };
        if self.pos >= self.end {
            return lit("$");
        }
        let ch = self.b[self.pos];
        match ch {
            b'(' => {
                if self.at(self.pos + 1) == b'(' {
                    let (saved, errs) = (self.pos, self.errors);
                    if self.scan_arith() {
                        let text = self.src[dollar..self.pos].to_string();
                        let parts = self.arith_parts(dollar + 3, arith_body_end(self.src, dollar + 3, self.pos));
                        return Dollar { text: text.clone(), raw: true, has_expansion: false, part: Some(Part::Arith { text, parts }) };
                    }
                    self.errors = errs;
                    self.pos = saved;
                }
                self.pos += 1;
                let inner_start = self.pos;
                let inner = self.extract_balanced();
                if self.unbalanced {
                    self.errors += 1;
                }
                let text = self.src[dollar..self.pos].to_string();
                let script = self.nested(inner_start, inner_start + inner.len());
                Dollar { text: text.clone(), raw: true, has_expansion: true, part: Some(Part::Command { text, script }) }
            }
            b'{' => match self.at(self.pos + 1) {
                b' ' | b'\t' | b'\n' => self.brace_substitution(dollar, 1),
                b'|' => self.brace_substitution(dollar, 2),
                _ => self.parameter_expansion(dollar),
            },
            b'\'' => {
                self.pos += 1;
                let (value, end, closed) = decode_ansi_c(self.src, self.pos, self.end);
                self.pos = end;
                if !closed {
                    self.errors += 1;
                }
                let text = self.src[dollar..self.pos].to_string();
                Dollar { text: value.clone(), raw: false, has_expansion: false, part: Some(Part::AnsiC { text, value }) }
            }
            b'"' => {
                self.pos += 1;
                let dq = self.read_double_quoted();
                let text = self.src[dollar..self.pos].to_string();
                let parts = dq.parts.unwrap_or_else(|| vec![Part::Literal { value: dq.text.clone(), text: self.src[dollar + 2..dq.end].to_string() }]);
                Dollar { text: dq.text, raw: false, has_expansion: dq.has_expansions, part: Some(Part::Locale { text, parts }) }
            }
            b'@' | b'*' | b'#' | b'?' | b'-' | b'$' | b'!' | b'0'..=b'9' => {
                self.pos += 1;
                let text = self.src[dollar..self.pos].to_string();
                Dollar { text: text.clone(), raw: true, has_expansion: false, part: Some(Part::Simple { text }) }
            }
            _ if is_id_start(ch) => {
                while self.pos < self.end && is_id(self.b[self.pos]) {
                    self.pos += 1;
                }
                let text = self.src[dollar..self.pos].to_string();
                Dollar { text: text.clone(), raw: true, has_expansion: false, part: Some(Part::Simple { text }) }
            }
            b'[' => match self.closing_delimiter_in(self.pos + 1, self.end, b']', false, false) {
                Some(close) => {
                    self.pos = close + 1;
                    let text = self.src[dollar..self.pos].to_string();
                    let parts = self.arith_parts(dollar + 2, close);
                    Dollar { text: text.clone(), raw: true, has_expansion: false, part: Some(Part::Arith { text, parts }) }
                }
                None => lit("$"),
            },
            _ => lit("$"),
        }
    }

    /// The body of an arithmetic expansion read as one word: bash expands its
    /// `$(...)`, backticks and `${...}` before it computes anything.
    pub(crate) fn arith_parts(&mut self, start: usize, end: usize) -> Vec<Part> {
        self.sub_field_word(start, end.max(start)).parts.unwrap_or_default()
    }

    pub(crate) fn brace_substitution(&mut self, dollar: usize, skip: usize) -> Dollar {
        self.pos += skip;
        let start = self.pos;
        let mut depth = 1;
        while self.pos < self.end {
            match self.b[self.pos] {
                b'{' => depth += 1,
                b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        self.pos += 1;
                        break;
                    }
                }
                b'\'' => {
                    self.pos += 1;
                    self.skip_sq();
                    continue;
                }
                b'"' => {
                    self.pos += 1;
                    self.skip_dq();
                    continue;
                }
                b'\\' => self.pos += 1,
                _ => {}
            }
            self.pos += 1;
        }
        self.pos = self.pos.min(self.end);
        // Unterminated, the last character (not byte) is the one dropped, as unbash does.
        let mut inner_end = self.pos.saturating_sub(1).max(start);
        while !self.src.is_char_boundary(inner_end) {
            inner_end -= 1;
        }
        let raw_inner = &self.src[start..inner_end];
        // unbash trims with JavaScript's `trim`.
        let inner_start = start + (raw_inner.len() - raw_inner.trim_start_matches(crate::js_text::is_js_space).len());
        let inner_len = crate::js_text::trim(raw_inner).len();
        let text = self.src[dollar..self.pos].to_string();
        let script = self.nested(inner_start, inner_start + inner_len);
        Dollar { text: text.clone(), raw: true, has_expansion: true, part: Some(Part::Command { text, script }) }
    }

    /// `buildHereDocParts`: the expansions of an unquoted heredoc body. Quotes are plain
    /// text there, and a backslash keeps only `$`, a backtick or another backslash.
    pub(crate) fn heredoc_expansions(&self, start: usize, end: usize) -> Vec<Part> {
        let mut body = Scanner::new(self.src, start, end, self.depth);
        let mut found = Vec::new();
        while body.pos < end {
            match body.b[body.pos] {
                b'\\' if matches!(body.at(body.pos + 1), b'$' | b'`' | b'\\') => body.pos += 2,
                b'$' => found.extend(body.read_dollar().part),
                b'`' => found.extend(body.read_backtick().part),
                _ => body.pos += 1,
            }
        }
        found
    }

    pub(crate) fn read_backtick(&mut self) -> Dollar {
        let start = self.pos + 1;
        self.pos = start;
        let mut inner = String::new();
        let mut escapes = false;
        while self.pos < self.end && self.b[self.pos] != b'`' {
            if self.b[self.pos] == b'\\' {
                escapes = true;
                self.pos += 1;
                if self.pos < self.end {
                    let c = self.b[self.pos];
                    if !matches!(c, b'$' | b'`' | b'\\') {
                        inner.push('\\');
                    }
                    let l = self.char_len(self.pos);
                    inner.push_str(&self.src[self.pos..self.pos + l]);
                    self.pos += l;
                }
            } else {
                let l = self.char_len(self.pos);
                inner.push_str(&self.src[self.pos..self.pos + l]);
                self.pos += l;
            }
        }
        let inner_end = self.pos;
        if self.pos < self.end {
            self.pos += 1;
        } else {
            self.errors += 1;
        }
        let text = self.src[start - 1..self.pos].to_string();
        let script = if escapes {
            nested_script(&inner, 0, inner.len(), self.depth + 1)
        } else {
            self.nested(start, inner_end)
        };
        Dollar { text: inner.clone(), raw: false, has_expansion: true, part: Some(Part::Command { text, script }) }
    }

    pub(crate) fn parameter_expansion(&mut self, dollar: usize) -> Dollar {
        let start = self.pos;
        self.pos += 1;
        let mut depth = 1;
        while self.pos < self.end && depth > 0 {
            let c = self.b[self.pos];
            match c {
                b'$' if self.at(self.pos + 1) == b'{' => {
                    depth += 1;
                    // unbash's own count of nested `${`: past 256 the command does not parse.
                    if self.depth + depth > MAX_DEPTH {
                        exceed();
                    }
                    self.pos += 2;
                    continue;
                }
                b'$' if self.at(self.pos + 1) == b'$' => {
                    self.pos += 2;
                    continue;
                }
                b'$' if self.at(self.pos + 1) == b'(' => {
                    self.pos += 2;
                    self.extract_balanced();
                    if self.unbalanced {
                        self.errors += 1;
                    }
                    continue;
                }
                b'`' => {
                    self.pos += 1;
                    self.skip_backtick_body();
                    continue;
                }
                b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        self.pos += 1;
                        break;
                    }
                }
                b'\\' => self.pos += 1,
                b'\'' => {
                    self.pos += 1;
                    if self.pos > start + 1 && self.b[self.pos - 2] == b'$' {
                        let (_, end, closed) = decode_ansi_c(self.src, self.pos, self.end);
                        self.pos = end;
                        if !closed {
                            self.errors += 1;
                        }
                    } else {
                        self.skip_sq();
                    }
                    continue;
                }
                b'"' => {
                    self.pos += 1;
                    self.skip_dq();
                    continue;
                }
                _ => {}
            }
            self.pos += 1;
        }
        self.pos = self.pos.min(self.end);
        let closed = depth == 0;
        if !closed {
            self.errors += 1;
        }
        let text = self.src[dollar..self.pos].to_string();
        let inner_end = if closed { self.pos - 1 } else { self.pos };
        let part = self.param_inner(text.clone(), start + 1, inner_end);
        Dollar { text, raw: true, has_expansion: false, part: Some(Part::Param(Box::new(part))) }
    }

    /// `parseParamInner`, reduced to what the guard reads.
    pub(crate) fn param_inner(&mut self, text: String, s: usize, e: usize) -> Param {
        let inner = &self.src[s..e];
        let ib = inner.as_bytes();
        let mut p = Param { text, parameter: String::new(), modified: false, opaque: false, operand: None, inner: Vec::new() };
        if inner.is_empty() {
            return p;
        }
        let mut i = 0;
        if ib[0] == b'!' {
            p.modified = true;
            i = 1;
        } else if ib[0] == b'#' {
            if ib.len() == 1 {
                p.parameter = "#".into();
                return p;
            }
            let name_end = scan_param_name(ib, 1);
            if ib[1] != b'#' && name_end > 1 {
                let mut end_i = name_end;
                let mut index = None;
                if end_i < ib.len() && ib[end_i] == b'[' {
                    if let Some(c) = self.closing_delimiter(s + end_i + 1, e, b']', false) {
                        index = Some((s + end_i + 1, c));
                        end_i = c - s + 1;
                    }
                }
                if end_i >= ib.len() {
                    p.modified = true;
                    p.parameter = inner[1..name_end].to_string();
                    // `${#a[...]}`: the index is arithmetic, as in `${a[...]}`.
                    if let Some((from, to)) = index {
                        p.opaque = true;
                        p.inner.push(self.sub_field_word(from, to));
                    }
                    return p;
                }
            }
            p.parameter = "#".into();
            i = 1;
        }
        if p.parameter.is_empty() {
            let n = scan_param_name(ib, i);
            p.parameter = inner[i..n].to_string();
            i = n;
        }
        if i < ib.len() && ib[i] == b'[' {
            if let Some(c) = self.closing_delimiter(s + i + 1, e, b']', false) {
                p.modified = true;
                p.opaque = true;
                p.inner.push(self.sub_field_word(s + i + 1, c));
                i = c - s + 1;
            }
        }
        if i >= ib.len() {
            return p;
        }
        p.modified = true;
        let op = ib[i];
        let two = |k: u8| i + 1 < ib.len() && ib[i + 1] == k;
        let operand_from = match op {
            b':' if i + 1 < ib.len() && matches!(ib[i + 1], b'-' | b'=' | b'+' | b'?') => Some(i + 2),
            b':' | b'/' => {
                p.opaque = true;
                // A slice or a replacement, read whole: the code in it is what the guard judges.
                p.inner.push(self.sub_field_word(s + i + 1, e));
                None
            }
            b'-' | b'=' | b'+' | b'?' | b'@' => Some(i + 1),
            b'#' | b'%' | b'^' | b',' => Some(if two(op) { i + 2 } else { i + 1 }),
            _ => None,
        };
        if let Some(from) = operand_from {
            if from < ib.len() || !matches!(op, b'^' | b',') {
                p.operand = Some(self.sub_field_word(s + from, e));
            }
        }
        p
    }

    /// `parseSubFieldWord`: a word over `[start, end)` where metacharacters are ordinary text.
    pub fn sub_field_word(&mut self, start: usize, end: usize) -> Word {
        let text = self.src[start..end].to_string();
        let embedded = self.b[start..end].iter().enumerate().any(|(k, &c)| {
            matches!(c, b'\\' | b'\'' | b'"' | b'$' | b'`') || (matches!(c, b'<' | b'>') && self.b.get(start + k + 1) == Some(&b'(') && start + k + 1 < end)
        });
        // Operands nest without a substitution between them (`${x:-${y:-...}}`): the open levels bound them.
        let parts = if embedded { self.within_level(|| structured(Scanner::new(self.src, start, end, self.depth).scan_word(true).parts)).flatten() } else { None };
        let value = word_value(&text, &parts);
        Word { text, value, parts }
    }

    pub(crate) fn read_double_quoted(&mut self) -> Dq {
        let mut text = String::new();
        let mut parts: Option<Vec<Part>> = None;
        let mut lit = String::new();
        let mut lit_start = self.pos;
        let mut has = false;
        while self.pos < self.end && self.b[self.pos] != b'"' {
            let run = self.pos;
            while self.pos < self.end && !matches!(self.b[self.pos], b'"' | b'\\' | b'$' | b'`') {
                self.pos += 1;
            }
            text.push_str(&self.src[run..self.pos]);
            lit.push_str(&self.src[run..self.pos]);
            if self.pos >= self.end || self.b[self.pos] == b'"' {
                break;
            }
            let ch = self.b[self.pos];
            if ch == b'\\' {
                self.pos += 1;
                if self.pos < self.end {
                    let n = self.b[self.pos];
                    if n == b'\n' {
                        self.pos += 1;
                        continue;
                    }
                    let l = self.char_len(self.pos);
                    let piece = if matches!(n, b'$' | b'`' | b'"' | b'\\') { self.src[self.pos..self.pos + l].to_string() } else { format!("\\{}", &self.src[self.pos..self.pos + l]) };
                    text.push_str(&piece);
                    lit.push_str(&piece);
                    self.pos += l;
                }
                continue;
            }
            let at = self.pos;
            let r = if ch == b'$' {
                if matches!(self.at(self.pos + 1), b'"' | b'\'') {
                    text.push('$');
                    lit.push('$');
                    self.pos += 1;
                    continue;
                }
                self.read_dollar()
            } else {
                self.read_backtick()
            };
            text.push_str(&r.text);
            has |= r.has_expansion;
            match r.part {
                Some(part) if !matches!(part, Part::AnsiC { .. } | Part::Locale { .. }) => {
                    let list = parts.get_or_insert_with(Vec::new);
                    if !lit.is_empty() {
                        list.push(Part::Literal { value: std::mem::take(&mut lit), text: self.src[lit_start..at].to_string() });
                    }
                    list.push(part);
                    lit_start = self.pos;
                }
                _ => lit.push_str(&r.text),
            }
        }
        if let Some(list) = parts.as_mut() {
            if !lit.is_empty() {
                list.push(Part::Literal { value: lit, text: self.src[lit_start..self.pos].to_string() });
            }
        }
        let end = self.pos;
        if self.pos < self.end {
            self.pos += 1;
        } else {
            self.errors += 1;
        }
        Dq { text, parts, has_expansions: has, end }
    }

    /// `scanBraceExpansion`: the end of a `{a,b}` / `{1..3}` at `pos`, or none.
    pub(crate) fn brace_end(&self, pos: usize) -> Option<usize> {
        let next = self.at(pos + 1);
        if next <= b' ' || next == b'}' {
            return None;
        }
        let mut depth = 1;
        let mut sep = false;
        let mut p = pos + 1;
        while p < self.end && depth > 0 {
            let c = self.b[p];
            if c == b'{' {
                depth += 1;
            } else if c == b'}' {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            } else if c <= b' ' || matches!(c, b';' | b'|' | b'&') {
                return None;
            } else if depth == 1 && (c == b',' || (c == b'.' && self.at(p + 1) == b'.')) {
                sep = true;
            }
            if c == b'\\' {
                p += 1;
            }
            p += 1;
        }
        (depth == 0 && sep).then_some(p + 1)
    }

    /// `readWordText` (and `readInnerWordText` when `embedded`), always building parts.
    pub fn scan_word(&mut self, embedded: bool) -> Scan {
        let mut s = Scan { parts: Vec::new(), text: String::new(), raw: true, quoted: false, has_expansions: false, keyword_eligible: true };
        let mut lit = String::new();
        let mut lit_start = self.pos;
        let mut last: u8 = 0;
        macro_rules! flush {
            ($upto:expr) => {
                if !lit.is_empty() {
                    s.parts.push(Part::Literal { value: std::mem::take(&mut lit), text: self.src[lit_start..$upto].to_string() });
                }
            };
        }
        while self.pos < self.end {
            let ch = self.b[self.pos];
            // `readInnerWordText` reads a `<(...)` / `>(...)` as a process substitution, metacharacters or not.
            if embedded && matches!(ch, b'<' | b'>') && self.at(self.pos + 1) == b'(' {
                flush!(self.pos);
                let part = self.process_word();
                s.text.push_str(part.text());
                s.parts.push(part);
                last = b')';
                lit_start = self.pos;
                continue;
            }
            // `readInnerWordText` knows no extended glob and no array: there `=(` and `@(` are text,
            // and a `$(` after them is still a substitution (`$((x=( $(cmd) )))`).
            if ch >= 128 || !is_special(ch) || (embedded && is_meta(ch)) {
                let l = self.char_len(self.pos);
                let piece = &self.src[self.pos..self.pos + l];
                s.text.push_str(piece);
                lit.push_str(piece);
                last = self.b[self.pos + l - 1];
                self.pos += l;
                continue;
            }
            if is_meta(ch) {
                if ch == b'(' && is_extglob_prefix(last) {
                    s.keyword_eligible = false;
                    let prefix = last;
                    self.pos += 1;
                    let inner = self.pos;
                    let close = self.closing_delimiter(inner, self.end, b')', prefix == b'=');
                    self.pos = close.map_or(self.end, |c| c + 1);
                    if close.is_none() {
                        self.errors += 1;
                    }
                    last = self.b[self.pos - 1];
                    let eg = format!("({}", &self.src[inner..self.pos]);
                    s.text.push_str(&eg);
                    if prefix == b'=' {
                        lit.push_str(&eg);
                    } else {
                        lit.pop();
                        flush!(inner - 2);
                        let pattern_end = close.unwrap_or(self.end);
                        let parts = self.within_level(|| structured(Scanner::new(self.src, inner, pattern_end, self.depth).scan_word(true).parts)).flatten().unwrap_or_default();
                        s.parts.push(Part::ExtGlob { text: self.src[inner - 2..self.pos].to_string(), parts });
                        lit_start = self.pos;
                    }
                    continue;
                }
                break;
            }
            match ch {
                b'\\' => {
                    self.pos += 1;
                    if self.pos < self.end {
                        if self.b[self.pos] == b'\n' {
                            self.pos += 1;
                            s.raw = false;
                        } else {
                            s.quoted = true;
                            s.keyword_eligible = false;
                            s.raw = false;
                            let l = self.char_len(self.pos);
                            let piece = &self.src[self.pos..self.pos + l];
                            s.text.push_str(piece);
                            lit.push_str(piece);
                            last = self.b[self.pos + l - 1];
                            self.pos += l;
                        }
                    } else {
                        s.quoted = true;
                        s.keyword_eligible = false;
                        last = b'\\';
                        s.text.push('\\');
                        lit.push('\\');
                    }
                }
                b'\'' => {
                    let sq = self.pos;
                    s.quoted = true;
                    s.keyword_eligible = false;
                    s.raw = false;
                    self.pos += 1;
                    let start = self.pos;
                    while self.pos < self.end && self.b[self.pos] != b'\'' {
                        self.pos += 1;
                    }
                    if self.pos > start {
                        last = self.b[self.pos - 1];
                    }
                    let value = self.src[start..self.pos].to_string();
                    s.text.push_str(&value);
                    if self.pos < self.end {
                        self.pos += 1;
                    } else {
                        self.errors += 1;
                    }
                    flush!(sq);
                    s.parts.push(Part::Single { value, text: self.src[sq..self.pos].to_string() });
                    lit_start = self.pos;
                }
                b'"' => {
                    let dq_start = self.pos;
                    s.quoted = true;
                    s.keyword_eligible = false;
                    s.raw = false;
                    self.pos += 1;
                    let dq = self.read_double_quoted();
                    if dq.end > dq_start + 1 {
                        last = self.b[dq.end - 1];
                    }
                    s.has_expansions |= dq.has_expansions;
                    s.text.push_str(&dq.text);
                    flush!(dq_start);
                    let parts = dq.parts.unwrap_or_else(|| vec![Part::Literal { value: dq.text.clone(), text: self.src[dq_start + 1..dq.end].to_string() }]);
                    s.parts.push(Part::Double { text: self.src[dq_start..self.pos].to_string(), parts });
                    lit_start = self.pos;
                }
                b'$' | b'`' => {
                    s.keyword_eligible = false;
                    let at = self.pos;
                    let r = if ch == b'$' { self.read_dollar() } else { self.read_backtick() };
                    if !r.raw {
                        s.raw = false;
                    }
                    if self.pos > at {
                        last = self.b[self.pos - 1];
                    }
                    s.has_expansions |= r.has_expansion;
                    s.text.push_str(&r.text);
                    match r.part {
                        Some(part) => {
                            flush!(at);
                            s.parts.push(part);
                            lit_start = self.pos;
                        }
                        None => lit.push_str(&r.text),
                    }
                }
                _ => {
                    // `{`
                    match self.brace_end(self.pos) {
                        Some(end) => {
                            s.keyword_eligible = false;
                            last = self.b[end - 1];
                            let text = self.src[self.pos..end].to_string();
                            s.text.push_str(&text);
                            flush!(self.pos);
                            let inner = self.sub_field_word(self.pos + 1, end - 1);
                            s.parts.push(Part::Brace { text, parts: inner.parts.unwrap_or_default() });
                            self.pos = end;
                            lit_start = end;
                        }
                        None => {
                            last = b'{';
                            s.text.push('{');
                            lit.push('{');
                            self.pos += 1;
                        }
                    }
                }
            }
        }
        flush!(self.pos);
        s
    }

    /// A process substitution word `<(...)` / `>(...)` at `pos`, past its `)`.
    pub fn process_word(&mut self) -> Part {
        let start = self.pos;
        self.pos += 2;
        let inner = self.extract_balanced();
        if self.unbalanced {
            self.errors += 1;
        }
        let script = self.nested(start + 2, start + 2 + inner.len());
        Part::Process { text: self.src[start..self.pos].to_string(), script }
    }

    /// Runs a recursive read one open level deeper; none once the parse gave up.
    fn within_level<T>(&self, read: impl FnOnce() -> T) -> Option<T> {
        if exceeded() {
            return None;
        }
        let out = open_level().then(read);
        close_level();
        out
    }

    pub fn word_from_scan(&self, start: usize, scan: Scan) -> Word {
        let text = self.src[start..self.pos].to_string();
        let parts = structured(scan.parts);
        let value = word_value(&text, &parts);
        Word { text, value, parts }
    }
}




/// Where an arithmetic body read up to `end` stops: unbash drops the last two
/// UTF-16 units, the `))`, even when the input ended before them.
pub(crate) fn arith_body_end(src: &str, start: usize, end: usize) -> usize {
    let mut at = end;
    let mut units = 0;
    for c in src[start..end].chars().rev() {
        if units >= 2 {
            break;
        }
        units += c.len_utf16();
        at -= c.len_utf8();
    }
    at
}

/// `scanParamName`.
fn scan_param_name(s: &[u8], start: usize) -> usize {
    let mut i = start;
    let Some(&c) = s.get(i) else { return i };
    if matches!(c, b'@' | b'*' | b'#' | b'?' | b'-' | b'$' | b'!') {
        return i + 1;
    }
    if c.is_ascii_digit() {
        while i < s.len() && s[i].is_ascii_digit() {
            i += 1;
        }
        return i;
    }
    if is_id_start(c) {
        i += 1;
        while i < s.len() && is_id(s[i]) {
            i += 1;
        }
    }
    i
}