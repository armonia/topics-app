//! The skipping half of the shell scanner: quotes, balanced parentheses,
//! heredoc bodies and arithmetic, found the way `unbash`'s lexer finds them.

use crate::shell_lexer::{is_meta, Scanner, MAX_DEPTH};

impl<'a> Scanner<'a> {
    pub fn skip_spaces(&mut self) {
        while self.pos < self.end {
            match self.b[self.pos] {
                b' ' | b'\t' => self.pos += 1,
                b'\\' if self.at(self.pos + 1) == b'\n' => self.pos += 2,
                _ => break,
            }
        }
    }

    pub fn skip_sq(&mut self) {
        while self.pos < self.end && self.b[self.pos] != b'\'' {
            self.pos += 1;
        }
        if self.pos < self.end {
            self.pos += 1;
        }
    }

    pub(crate) fn skip_backtick_body(&mut self) {
        while self.pos < self.end && self.b[self.pos] != b'`' {
            if self.b[self.pos] == b'\\' {
                self.pos += 1;
            }
            self.pos += 1;
        }
        if self.pos < self.end {
            self.pos += 1;
        }
        self.pos = self.pos.min(self.end);
    }

    pub fn skip_dq(&mut self) {
        while self.pos < self.end {
            let c = self.b[self.pos];
            match c {
                b'"' => {
                    self.pos += 1;
                    return;
                }
                b'\\' => {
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
                b'$' if self.at(self.pos + 1) == b'{' => {
                    self.pos += 2;
                    let mut d = 1;
                    while self.pos < self.end && d > 0 {
                        match self.b[self.pos] {
                            b'}' => {
                                d -= 1;
                                if d == 0 {
                                    self.pos += 1;
                                    break;
                                }
                            }
                            b'{' if self.b[self.pos - 1] == b'$' => d += 1,
                            b'\\' => self.pos += 1,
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
                            _ => {}
                        }
                        self.pos += 1;
                    }
                    continue;
                }
                b'`' => {
                    self.pos += 1;
                    self.skip_backtick_body();
                    continue;
                }
                _ => self.pos += 1,
            }
        }
        self.pos = self.pos.min(self.end);
    }

    /// `findClosingShellDelimiter`: the offset of the `closing` byte that ends what opens at `start`, or none.
    pub fn closing_delimiter(&mut self, start: usize, end: usize, closing: u8, comments: bool) -> Option<usize> {
        self.closing_delimiter_in(start, end, closing, comments, true)
    }

    /// `findClosingShellDelimiter` with its `braces` flag: false for `$[ ]`, whose end a `${` does not hide.
    pub fn closing_delimiter_in(&mut self, start: usize, end: usize, closing: u8, comments: bool, braces: bool) -> Option<usize> {
        let (saved_pos, saved_end, saved_unb) = (self.pos, self.end, self.unbalanced);
        self.end = end.min(self.end);
        let mut stack = vec![closing];
        let mut pos = start;
        let mut found = None;
        while pos < self.end {
            let ch = self.b[pos];
            if ch == b'\\' {
                pos += 2;
                continue;
            }
            if ch == b'#' && comments && (pos == start || is_meta(self.b[pos - 1])) {
                while pos < self.end && self.b[pos] != b'\n' {
                    pos += 1;
                }
                continue;
            }
            if ch == b'\'' || ch == b'"' {
                self.pos = pos + 1;
                if ch == b'\'' {
                    self.skip_sq()
                } else {
                    self.skip_dq()
                }
                pos = self.pos;
                continue;
            }
            if ch == b'`' {
                self.pos = pos + 1;
                self.skip_backtick_body();
                pos = self.pos;
                continue;
            }
            if matches!(ch, b'$' | b'<' | b'>') && self.at(pos + 1) == b'(' {
                self.pos = pos + 2;
                self.extract_balanced();
                pos = self.pos;
                continue;
            }
            if ch == b'$' && pos + 1 < self.end {
                match self.b[pos + 1] {
                    b'$' => {
                        pos += 2;
                        continue;
                    }
                    b'{' if braces => {
                        stack.push(b'}');
                        pos += 2;
                        continue;
                    }
                    _ => {}
                }
            }
            let expected = *stack.last().unwrap();
            if (expected == b']' && ch == b'[') || (expected == b')' && ch == b'(') {
                stack.push(expected);
            } else if ch == expected {
                stack.pop();
                if stack.is_empty() {
                    found = Some(pos);
                    break;
                }
            }
            pos += 1;
        }
        self.pos = saved_pos;
        self.end = saved_end;
        self.unbalanced = saved_unb;
        found
    }

    /// `extractBalanced`: from just past a `(`, to just past its `)`; the inner text. Sets `unbalanced`.
    pub fn extract_balanced(&mut self) -> String {
        let start = self.pos;
        self.unbalanced = false;
        let mut depth = 1usize;
        let mut case_depth = 0usize;
        let mut case_parens = 0usize;
        let mut pending: Vec<(String, bool, bool)> = Vec::new();
        let mut arith_base: Option<usize> = None;
        let arith_extent = start >= 2 && self.b[start..].first() == Some(&b'(') && self.b[start - 1] == b'(' && self.b[start - 2] == b'$';
        let mut substitutions = 0usize;
        while self.pos < self.end && depth > 0 {
            let ch = self.b[self.pos];
            match ch {
                b'(' => {
                    if arith_base.is_none() && self.at(self.pos + 1) == b'(' {
                        arith_base = Some(depth);
                    }
                    // unbash counts every nested `$(` here, `$((` included, against the
                    // shared depth: a chain of the two kinds stops parsing past 256.
                    if self.pos > 0 && self.b[self.pos - 1] == b'$' {
                        substitutions += 1;
                        if substitutions + self.depth >= MAX_DEPTH {
                            crate::shell_lexer::exceed();
                        }
                    }
                    depth += 1;
                    if case_depth > 0 {
                        case_parens += 1;
                    }
                    self.pos += 1;
                }
                b')' => {
                    if case_depth > 0 && case_parens == 0 {
                        self.pos += 1;
                    } else {
                        if case_depth > 0 {
                            case_parens -= 1;
                        }
                        depth -= 1;
                        if depth == 0 {
                            let inner = self.src[start..self.pos].to_string();
                            self.pos += 1;
                            return inner;
                        }
                        if arith_base.is_some_and(|a| depth <= a) {
                            arith_base = None;
                        }
                        self.pos += 1;
                    }
                }
                b'\\' => self.pos = (self.pos + 2).min(self.end),
                b'\'' => {
                    self.pos += 1;
                    self.skip_sq();
                }
                b'"' => {
                    self.pos += 1;
                    self.skip_dq();
                }
                b'`' => {
                    self.pos += 1;
                    self.skip_backtick_body();
                }
                b'<' if arith_base.is_none() && self.at(self.pos + 1) == b'<' => {
                    if self.at(self.pos + 2) == b'<' {
                        self.pos += 3;
                    } else {
                        self.pos += 2;
                        let strip = self.at(self.pos) == b'-';
                        if strip {
                            self.pos += 1;
                        }
                        self.skip_spaces();
                        let (delim, quoted) = self.heredoc_delimiter();
                        if !delim.is_empty() || quoted {
                            pending.push((delim, strip, quoted));
                        }
                    }
                }
                b'\n' if !pending.is_empty() => {
                    self.pos += 1;
                    for (d, strip, quoted) in std::mem::take(&mut pending) {
                        self.skip_heredoc_body(&d, strip, true, quoted);
                    }
                }
                b'#' if arith_base.is_none() && !arith_extent && (self.pos == start || is_meta(self.b[self.pos - 1])) => {
                    while self.pos < self.end && self.b[self.pos] != b'\n' {
                        self.pos += 1;
                    }
                }
                _ => {
                    let w = self.pos;
                    while self.pos < self.end && (self.b[self.pos] >= 128 || !crate::shell_lexer::is_special(self.b[self.pos])) {
                        self.pos += 1;
                    }
                    if self.pos > w {
                        // In bytes: an escape before a non-ASCII character leaves `w` inside it.
                        let word = &self.b[w..self.pos];
                        let starts = w == start || is_meta(self.b[w - 1]);
                        if starts && word == b"case" {
                            case_depth += 1;
                        } else if starts && word == b"esac" && case_depth > 0 {
                            case_depth -= 1;
                            if case_depth == 0 {
                                case_parens = 0;
                            }
                        }
                    } else {
                        self.pos += 1;
                    }
                }
            }
        }
        self.unbalanced = true;
        self.src[start..self.pos.min(self.end)].to_string()
    }

    /// `readHereDocDelimiter`: the delimiter after quote removal, and whether any part was quoted.
    pub fn heredoc_delimiter(&mut self) -> (String, bool) {
        let mut d = String::new();
        let mut quoted = false;
        while self.pos < self.end {
            let c = self.b[self.pos];
            match c {
                b'\'' => {
                    quoted = true;
                    self.pos += 1;
                    let s = self.pos;
                    while self.pos < self.end && self.b[self.pos] != b'\'' {
                        self.pos += 1;
                    }
                    d.push_str(&self.src[s..self.pos]);
                    if self.pos < self.end {
                        self.pos += 1;
                    }
                }
                b'"' => {
                    quoted = true;
                    self.pos += 1;
                    while self.pos < self.end && self.b[self.pos] != b'"' {
                        if self.b[self.pos] == b'\\' && self.pos + 1 < self.end {
                            let n = self.b[self.pos + 1];
                            if n == b'\n' {
                                self.pos += 2;
                                continue;
                            }
                            if matches!(n, b'$' | b'`' | b'"' | b'\\') {
                                self.pos += 1;
                            }
                        }
                        let l = self.char_len(self.pos);
                        d.push_str(&self.src[self.pos..self.pos + l]);
                        self.pos += l;
                    }
                    if self.pos < self.end {
                        self.pos += 1;
                    }
                }
                b'\\' => {
                    if self.at(self.pos + 1) == b'\n' {
                        self.pos += 2;
                        continue;
                    }
                    quoted = true;
                    self.pos += 1;
                    if self.pos < self.end {
                        let l = self.char_len(self.pos);
                        d.push_str(&self.src[self.pos..self.pos + l]);
                        self.pos += l;
                    } else {
                        d.push('\\');
                    }
                }
                b'`' => {
                    let s = self.pos;
                    self.pos += 1;
                    self.skip_backtick_body();
                    d.push_str(&self.src[s..self.pos]);
                }
                b'$' => {
                    if matches!(self.at(self.pos + 1), b'\'' | b'"') {
                        quoted = true;
                    }
                    let r = self.read_dollar();
                    d.push_str(&r.text);
                }
                _ if is_meta(c) => break,
                _ => {
                    let l = self.char_len(self.pos);
                    d.push_str(&self.src[self.pos..self.pos + l]);
                    self.pos += l;
                }
            }
        }
        (d, quoted)
    }

    /// `skipHereDocBody`: past the body and its delimiter line; returns where the body ends.
    pub fn skip_heredoc_body(&mut self, delim: &str, strip: bool, paren_ends: bool, quoted: bool) -> usize {
        while self.pos < self.end {
            let mut line_start = self.pos;
            let line_end = self.src[self.pos..self.end].find('\n').map_or(self.end, |i| self.pos + i);
            if strip {
                while line_start < line_end && self.b[line_start] == b'\t' {
                    line_start += 1;
                }
            }
            if &self.src[line_start..line_end] == delim {
                let body_end = self.pos;
                self.pos = if line_end < self.end { line_end + 1 } else { line_end };
                return body_end;
            }
            if paren_ends {
                if let Some(after) = self.match_delimiter(delim, line_start, !quoted) {
                    let logical = self.logical_line_end(line_start, !quoted);
                    if self.src[after..self.end].find(')').is_some_and(|i| after + i < logical) {
                        let body_end = self.pos;
                        self.pos = after;
                        return body_end;
                    }
                }
            }
            self.pos = if line_end < self.end { line_end + 1 } else { line_end };
        }
        self.pos
    }

    pub(crate) fn match_delimiter(&self, delim: &str, line_start: usize, join: bool) -> Option<usize> {
        let d = delim.as_bytes();
        let mut pos = line_start;
        let mut i = 0;
        while i < d.len() {
            if join && self.at(pos) == b'\\' && self.at(pos + 1) == b'\n' {
                pos += 2;
                continue;
            }
            if pos >= self.end || self.b[pos] != d[i] {
                return None;
            }
            pos += 1;
            i += 1;
        }
        Some(pos)
    }

    pub(crate) fn logical_line_end(&self, from: usize, join: bool) -> usize {
        let mut pos = from;
        while pos < self.end {
            let c = self.b[pos];
            if c == b'\n' {
                return pos;
            }
            pos += if join && c == b'\\' { 2 } else { 1 };
        }
        self.end
    }

    /// `scanArithmeticBody` from a `((` at `pos`: true when it is arithmetic, with `pos` past its `))`.
    pub fn scan_arith(&mut self) -> bool {
        self.pos += 2;
        let body_start = self.pos;
        let mut depth = 1usize;
        let mut paren = 0usize;
        let mut parent_paren = 0usize;
        let mut parens: Vec<usize> = Vec::new();
        while self.pos < self.end && depth > 0 {
            let c = self.b[self.pos];
            match c {
                b'\\' => self.pos += 2,
                b'\'' => {
                    self.pos += 1;
                    self.skip_sq();
                }
                b'"' => {
                    self.pos += 1;
                    self.skip_dq();
                }
                b'`' => {
                    self.pos += 1;
                    self.skip_backtick_body();
                }
                b'$' if self.pos + 2 < self.end && self.b[self.pos + 1] == b'(' && self.b[self.pos + 2] != b'(' => {
                    self.pos += 2;
                    self.extract_balanced();
                    if self.unbalanced {
                        self.errors += 1;
                    }
                }
                b'$' if self.at(self.pos + 1) == b'{' => {
                    let close = self.closing_delimiter(self.pos + 2, self.end, b'}', false);
                    self.pos = close.map_or(self.end, |c| c + 1);
                }
                b'<' | b'>' if self.at(self.pos + 1) == b'(' => {
                    self.pos += 2;
                    self.extract_balanced();
                }
                b'(' => {
                    if self.pos > 0 && self.b[self.pos - 1] == b'$' && self.at(self.pos + 1) == b'(' {
                        if depth == 1 {
                            parent_paren = paren;
                        } else {
                            parens.push(paren);
                        }
                        depth += 1;
                        // unbash refuses 256 nested arithmetic expansions past the outer one.
                        if self.depth + depth > crate::shell_lexer::MAX_DEPTH {
                            crate::shell_lexer::exceed();
                        }
                        paren = 0;
                        self.pos += 2;
                    } else {
                        paren += 1;
                        self.pos += 1;
                    }
                }
                b')' if paren > 0 => {
                    paren -= 1;
                    self.pos += 1;
                }
                b')' if self.at(self.pos + 1) == b')' => {
                    depth -= 1;
                    self.pos += 2;
                    if depth == 0 {
                        break;
                    }
                    paren = if depth == 1 { parent_paren } else { parens.pop().unwrap_or(0) };
                }
                b')' if depth == 1 => return false,
                _ => self.pos += 1,
            }
        }
        // Never closed, with code in it: bash runs none of it, and unbash's reading of it
        // (arithmetic or a substitution) is not ported. Not read is refused.
        let body = &self.b[body_start..self.pos.min(self.end)];
        if depth > 0 && body.windows(2).any(|w| matches!(w, [b'$' | b'<' | b'>', b'('])) || depth > 0 && body.contains(&b'`') {
            self.errors += 1;
        }
        self.pos = self.pos.min(self.end);
        true
    }

}
