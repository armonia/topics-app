//! The parsed tree as JSON, to compare it with `unbash`'s on the same input.
//! Written by hand so a lone surrogate comes out as JSON.stringify writes it.

use super::*;

struct Out(String);

impl Out {
    fn str(&mut self, v: &[u16]) {
        self.0.push('"');
        for c in char::decode_utf16(v.iter().copied()) {
            match c {
                Ok('"') => self.0.push_str("\\\""),
                Ok('\\') => self.0.push_str("\\\\"),
                // Line readers split on U+2028 and U+2029 too.
                Ok(c) if (c as u32) < 32 || matches!(c, '\u{2028}' | '\u{2029}') => self.0.push_str(&format!("\\u{:04x}", c as u32)),
                Ok(c) => self.0.push(c),
                Err(e) => self.0.push_str(&format!("\\u{:04x}", e.unpaired_surrogate())),
            }
        }
        self.0.push('"');
    }

    fn opt(&mut self, v: Option<&[u16]>) {
        match v {
            Some(v) => self.str(v),
            None => self.0.push_str("null"),
        }
    }

    fn raw(&mut self, v: &str) {
        self.0.push_str(v);
    }

    fn list<T>(&mut self, items: &[T], mut f: impl FnMut(&mut Out, &T)) {
        self.raw("[");
        for (i, item) in items.iter().enumerate() {
            if i > 0 {
                self.raw(",");
            }
            f(self, item);
        }
        self.raw("]");
    }

    fn parts(&mut self, parts: Option<&[Part]>) {
        match parts {
            None => self.raw("null"),
            Some(parts) => self.list(parts, |o, p| o.part(p)),
        }
    }

    fn part(&mut self, p: &Part) {
        let Some(_frame) = enter() else { return self.raw("null") };
        self.raw("[");
        let kind = match p {
            Part::Literal { .. } => "Literal",
            Part::SingleQuoted { .. } => "SingleQuoted",
            Part::AnsiC { .. } => "AnsiCQuoted",
            Part::DoubleQuoted { .. } => "DoubleQuoted",
            Part::Locale { .. } => "LocaleString",
            Part::Simple { .. } => "SimpleExpansion",
            Part::Param(_) => "ParameterExpansion",
            Part::Command(_) => "CommandExpansion",
            Part::Arithmetic { .. } => "ArithmeticExpansion",
            Part::Process(_) => "ProcessSubstitution",
            Part::ExtGlob { .. } => "ExtendedGlob",
            Part::Brace { .. } => "BraceExpansion",
        };
        self.raw(&format!("\"{kind}\","));
        self.str(p.text());
        match p {
            Part::Literal { value, .. } | Part::SingleQuoted { value, .. } | Part::AnsiC { value, .. } => {
                self.raw(",");
                self.str(value);
            }
            Part::DoubleQuoted { parts, .. } | Part::Locale { parts, .. } => {
                self.raw(",");
                self.parts(Some(parts));
            }
            Part::Simple { .. } => {}
            Part::Param(p) => {
                self.raw(",");
                self.str(&p.parameter);
                self.raw(",");
                self.opt(p.index.as_deref());
                self.raw(",");
                self.parts(p.index_parts.as_deref().map(Vec::as_slice));
                self.raw(&format!(",{},{},", p.indirect, p.length));
                self.opt(p.operator.as_deref());
                self.raw(",");
                self.opt_word(p.operand.as_ref());
                self.raw(",");
                self.opt_word(p.slice.as_ref().map(|s| &s.0));
                self.raw(",");
                self.opt_word(p.slice.as_ref().and_then(|s| s.1.as_ref()));
                self.raw(",");
                self.opt_word(p.replace.as_ref().map(|r| &r.0));
                self.raw(",");
                self.opt_word(p.replace.as_ref().map(|r| &r.1));
            }
            Part::Command(sub) => {
                self.raw(",");
                self.sub(sub);
            }
            Part::Process(sub) => {
                self.raw(",");
                self.str(&[sub.operator]);
                self.raw(",");
                self.sub(sub);
            }
            Part::Arithmetic { expression, .. } => {
                self.raw(",");
                self.arith(expression.as_deref());
            }
            Part::ExtGlob { operator, pattern, parts, .. } => {
                self.raw(",");
                self.str(operator);
                self.raw(",");
                self.str(pattern);
                self.raw(",");
                self.parts(parts.as_deref().map(Vec::as_slice));
            }
            Part::Brace { parts, .. } => {
                self.raw(",");
                self.parts(parts.as_deref().map(Vec::as_slice));
            }
        }
        self.raw("]");
    }

    fn sub(&mut self, sub: &Sub) {
        match sub.script() {
            Some(script) => self.script(script),
            None => self.raw("null"),
        }
    }

    fn arith(&mut self, a: Option<&Arith>) {
        match a {
            None => self.raw("null"),
            Some(a) => self.arith_node(a, a.root),
        }
    }

    fn arith_node(&mut self, a: &Arith, id: usize) {
        let Some(n) = a.nodes.get(id) else { return self.raw("null") };
        self.raw(&format!("[{},{},", n.pos, n.end));
        match &n.kind {
            ArithKind::Binary { operator, left, right } => {
                self.raw(&format!("\"bin\",\"{operator}\","));
                self.arith_node(a, *left);
                self.raw(",");
                self.arith_node(a, *right);
            }
            ArithKind::Unary { operator, operand, prefix } => {
                self.raw(&format!("\"un\",\"{operator}\",{prefix},"));
                self.arith_node(a, *operand);
            }
            ArithKind::Ternary { test, consequent, alternate } => {
                self.raw("\"ter\",");
                self.arith_node(a, *test);
                self.raw(",");
                self.arith_node(a, *consequent);
                self.raw(",");
                self.arith_node(a, *alternate);
            }
            ArithKind::Group { expression } => {
                self.raw("\"group\",");
                self.arith_node(a, *expression);
            }
            ArithKind::Word { value, parts } => {
                self.raw("\"word\",");
                self.str(value);
                self.raw(",");
                self.parts(parts.as_deref().map(Vec::as_slice));
            }
            ArithKind::Command { sub } => {
                self.raw("\"cmd\",");
                self.str(&sub.text);
                self.raw(",");
                self.sub(sub);
            }
        }
        self.raw("]");
    }

    fn word(&mut self, w: &Word) {
        self.raw(&format!("[{},{},", w.pos, w.end));
        self.str(&w.text);
        self.raw(",");
        self.str(&w.value());
        self.raw(",");
        self.parts(w.parts());
        self.raw("]");
    }

    fn opt_word(&mut self, w: Option<&Word>) {
        match w {
            Some(w) => self.word(w),
            None => self.raw("null"),
        }
    }

    fn words(&mut self, w: &[Word]) {
        self.list(w, |o, w| o.word(w));
    }

    fn redirects(&mut self, r: &[Redirect]) {
        self.list(r, |o, r| {
            o.raw(&format!("[{},{},", r.pos, r.end));
            o.str(&r.operator);
            o.raw(",");
            o.opt_word(r.target.as_ref());
            o.raw(&format!(",{},", r.has_descriptor));
            o.opt(r.variable_name.as_deref());
            o.raw(",");
            o.opt(r.content.borrow().as_deref());
            let heredoc = r.heredoc.borrow();
            o.raw(&format!(",{},", heredoc.quoted));
            o.opt_word(heredoc.body.as_ref());
            o.raw("]");
        });
    }

    fn statement(&mut self, s: &Statement) {
        self.raw(&format!("[\"Statement\",{},{},{},", s.pos, s.end, s.background));
        self.node(&s.command);
        self.raw(",");
        self.redirects(&s.redirects);
        self.raw("]");
    }

    fn compound(&mut self, l: &List) {
        self.raw(&format!("[\"CompoundList\",{},{},", l.pos, l.end));
        self.list(&l.commands, |o, s| o.statement(s));
        self.raw("]");
    }

    fn lazy(&mut self, a: Option<&LazyArith>) {
        self.arith(a.and_then(LazyArith::get));
    }

    fn node(&mut self, n: &Node) {
        let Some(_frame) = enter() else { return self.raw("null") };
        let head = |o: &mut Out, kind: &str| o.raw(&format!("[\"{kind}\",{},{}", n.pos, n.end));
        match &n.kind {
            NodeKind::CompoundList(l) => return self.compound(l),
            NodeKind::Statement(s) => return self.statement(s),
            NodeKind::Command(c) => {
                head(self, "Command");
                self.raw(",");
                self.opt_word(c.name.as_ref());
                self.raw(",");
                self.list(&c.prefix, |o, a| {
                    o.raw(&format!("[{},{},", a.pos, a.end));
                    o.str(&a.text);
                    o.raw(",");
                    o.opt(a.name.as_deref());
                    o.raw(",");
                    o.opt_word(a.value.as_ref());
                    o.raw(&format!(",{},", a.append));
                    o.opt(a.index.as_deref());
                    o.raw(",");
                    o.parts(a.index_word.as_ref().and_then(Word::parts));
                    o.raw(",");
                    match &a.array {
                        Some(w) => o.words(w),
                        None => o.raw("null"),
                    }
                    o.raw("]");
                });
                self.raw(",");
                self.words(&c.suffix);
                self.raw(",");
                self.redirects(&c.redirects);
            }
            NodeKind::Pipeline { commands, negated, time } => {
                head(self, "Pipeline");
                self.raw(&format!(",{negated},{time},"));
                self.list(commands, |o, c| o.node(c));
            }
            NodeKind::AndOr { commands, and } => {
                head(self, "AndOr");
                self.raw(",");
                self.list(and, |o, a| o.raw(if *a { "\"&&\"" } else { "\"||\"" }));
                self.raw(",");
                self.list(commands, |o, c| o.node(c));
            }
            NodeKind::If { clause, then, other } => {
                head(self, "If");
                self.raw(",");
                self.compound(clause);
                self.raw(",");
                self.compound(then);
                self.raw(",");
                match other {
                    Some(o) => self.node(o),
                    None => self.raw("null"),
                }
            }
            NodeKind::For { name, wordlist, body } | NodeKind::Select { name, wordlist, body } => {
                head(self, if matches!(n.kind, NodeKind::For { .. }) { "For" } else { "Select" });
                self.raw(",");
                self.word(name);
                self.raw(",");
                self.words(wordlist);
                self.raw(",");
                self.compound(body);
            }
            NodeKind::ArithmeticFor { initialize, test, update, body } => {
                head(self, "ArithmeticFor");
                for e in [initialize, test, update] {
                    self.raw(",");
                    self.lazy(e.as_deref());
                }
                self.raw(",");
                self.compound(body);
            }
            NodeKind::While { until, clause, body } => {
                head(self, "While");
                self.raw(&format!(",\"{}\",", if *until { "until" } else { "while" }));
                self.compound(clause);
                self.raw(",");
                self.compound(body);
            }
            NodeKind::Function { name, body, redirects } => {
                head(self, "Function");
                self.raw(",");
                self.word(name);
                self.raw(",");
                self.node(body);
                self.raw(",");
                self.redirects(redirects);
            }
            NodeKind::Subshell { body } | NodeKind::BraceGroup { body } => {
                head(self, if matches!(n.kind, NodeKind::Subshell { .. }) { "Subshell" } else { "BraceGroup" });
                self.raw(",");
                self.compound(body);
            }
            NodeKind::Case { word, items } => {
                head(self, "Case");
                self.raw(",");
                self.word(word);
                self.raw(",");
                self.list(items, |o, i| {
                    o.raw(&format!("[{},{},", i.pos, i.end));
                    o.words(&i.pattern);
                    o.raw(",");
                    o.compound(&i.body);
                    o.raw(",");
                    o.opt(i.terminator.map(u).as_deref());
                    o.raw("]");
                });
            }
            NodeKind::Coproc { name, body, redirects } => {
                head(self, "Coproc");
                self.raw(",");
                self.opt_word(name.as_deref());
                self.raw(",");
                self.node(body);
                self.raw(",");
                self.redirects(redirects);
            }
            NodeKind::TestCommand { expression } => {
                head(self, "TestCommand");
                self.raw(",");
                self.test(expression, expression.root);
            }
            NodeKind::ArithmeticCommand { expression } => {
                head(self, "ArithmeticCommand");
                self.raw(",");
                self.lazy(Some(expression));
            }
        }
        self.raw("]");
    }

    fn test(&mut self, t: &Test, id: usize) {
        let Some(n) = t.nodes.get(id) else { return self.raw("null") };
        self.raw(&format!("[{},{},", n.pos, n.end));
        match &n.kind {
            TestKind::Unary { operator, operand } => {
                self.raw("\"unary\",");
                self.str(operator);
                self.raw(",");
                self.word(operand);
            }
            TestKind::Binary { operator, left, right } => {
                self.raw("\"binary\",");
                self.str(operator);
                self.raw(",");
                self.word(left);
                self.raw(",");
                self.word(right);
            }
            TestKind::Logical { and, left, right } => {
                self.raw(if *and { "\"&&\"," } else { "\"||\"," });
                self.test(t, *left);
                self.raw(",");
                self.test(t, *right);
            }
            TestKind::Not { operand } => {
                self.raw("\"not\",");
                self.test(t, *operand);
            }
            TestKind::Group { expression } => {
                self.raw("\"group\",");
                self.test(t, *expression);
            }
        }
        self.raw("]");
    }

    fn script(&mut self, s: &Script) {
        self.raw(&format!("[\"Script\",{},{},", s.pos, s.end));
        self.list(&s.commands, |o, st| o.statement(st));
        self.raw(",");
        self.list(&s.errors, |o, e| {
            o.raw(&format!("[{},", e.pos));
            o.str(&u(&e.message));
            o.raw("]");
        });
        self.raw("]");
    }
}

pub fn dump_script(script: &Script) -> String {
    let mut out = Out(String::new());
    out.script(script);
    out.0
}
