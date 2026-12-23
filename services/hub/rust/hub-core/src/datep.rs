//! Date.parse come V8 (src/date/dateparser*.{h,cc}): prima il formato ES5/ISO, poi il parser «legacy» sul resto.
//! Gli agenti scrivono `due`/`until` anche come «2026-11-06 10:00» o «Nov 6, 2026»: JS li accetta, qui pure.
use chrono::{Local, NaiveDateTime, TimeZone};

const NONE: i64 = i64::MIN;

#[derive(Clone, Copy, PartialEq, Debug)]
enum Kw { Invalid, Month(i64), AmPm(i64), Tz(i64), T }

#[derive(Clone, Copy, PartialEq, Debug)]
enum Tok { Num(i64, usize), Sym(char), Word(Kw, usize), Ws, Unknown, End }

impl Tok {
    fn fixed(&self, len: usize) -> bool { matches!(self, Tok::Num(_, l) if *l == len) }
    fn num(&self) -> i64 { if let Tok::Num(n, _) = self { *n } else { -1 } }
    fn sign(&self) -> Option<i64> { match self { Tok::Sym('+') => Some(1), Tok::Sym('-') => Some(-1), _ => None } }
    fn is_z(&self) -> bool { matches!(self, Tok::Word(Kw::Tz(0), 1)) }
}

// parole note: prefisso di 3 lettere minuscole; solo i mesi ammettono parole più lunghe
fn keyword(pre: &[u32; 3], len: usize) -> Kw {
    const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    const OTHER: [(&str, Kw); 16] = [
        ("am", Kw::AmPm(0)), ("pm", Kw::AmPm(12)), ("ut", Kw::Tz(0)), ("utc", Kw::Tz(0)), ("z", Kw::Tz(0)), ("gmt", Kw::Tz(0)),
        ("cdt", Kw::Tz(-5)), ("cst", Kw::Tz(-6)), ("edt", Kw::Tz(-4)), ("est", Kw::Tz(-5)), ("mdt", Kw::Tz(-6)),
        ("mst", Kw::Tz(-7)), ("pdt", Kw::Tz(-7)), ("pst", Kw::Tz(-8)), ("t", Kw::T), ("", Kw::Invalid),
    ];
    let eq = |w: &str| { let mut b = [0u32; 3]; for (i, c) in w.chars().enumerate() { b[i] = c as u32; } b == *pre };
    if let Some(i) = MONTHS.iter().position(|m| eq(m)) { return Kw::Month(i as i64 + 1); }
    OTHER.iter().find(|(w, _)| !w.is_empty() && eq(w) && len <= 3).map_or(Kw::Invalid, |(_, k)| *k)
}

fn is_ws(c: char) -> bool { c.is_whitespace() || c == '\u{feff}' }

fn tokenize(s: &str) -> Vec<Tok> {
    let c: Vec<char> = s.chars().collect();
    let (mut i, mut out) = (0, vec![]);
    while i < c.len() {
        let ch = c[i];
        if ch.is_ascii_digit() {
            let (mut n, mut len) = (0i64, 0);
            while i < c.len() && c[i].is_ascii_digit() {
                if len < 9 { n = n * 10 + (c[i] as i64 - '0' as i64); }
                len += 1; i += 1;
            }
            out.push(Tok::Num(n, len));
        } else if matches!(ch, ':' | '-' | '+' | '.' | ')') {
            out.push(Tok::Sym(ch)); i += 1;
        } else if ch >= 'A' && !is_ws(ch) {
            let (mut pre, mut len) = ([0u32; 3], 0);
            while i < c.len() && c[i] >= 'A' && !is_ws(c[i]) {
                if len < 3 { pre[len] = (c[i] as u32) | 0x20; }
                len += 1; i += 1;
            }
            out.push(Tok::Word(keyword(&pre, len), len));
        } else if is_ws(ch) {
            while i < c.len() && is_ws(c[i]) { i += 1; }
            out.push(Tok::Ws);
        } else if ch == '(' {
            let mut bal = 0;
            loop {
                if c[i] == ')' { bal -= 1 } else if c[i] == '(' { bal += 1 }
                i += 1;
                if bal <= 0 || i >= c.len() { break; }
            }
            out.push(Tok::Unknown);
        } else {
            out.push(Tok::Unknown); i += 1;
        }
    }
    out.push(Tok::End);
    out
}

struct Scan { t: Vec<Tok>, i: usize }
impl Scan {
    fn peek(&self) -> Tok { self.t[self.i] }
    fn next(&mut self) -> Tok { let t = self.t[self.i]; if t != Tok::End { self.i += 1; } t }
    fn skip(&mut self, c: char) -> bool { if self.peek() == Tok::Sym(c) { self.i += 1; true } else { false } }
}

#[derive(Default)]
struct Day { comp: Vec<i64>, named: Option<i64>, iso: bool }
struct Time { comp: Vec<i64>, offset: Option<i64> }
struct Zone { sign: Option<i64>, hour: i64, minute: i64 }

fn is_day(x: i64) -> bool { (1..=31).contains(&x) }
fn is_month(x: i64) -> bool { (1..=12).contains(&x) }
fn is_hour(x: i64) -> bool { (0..=23).contains(&x) }
fn is_minute(x: i64) -> bool { (0..=59).contains(&x) }
fn is_ms(x: i64) -> bool { (0..=999).contains(&x) }

impl Day {
    fn add(&mut self, n: i64) -> bool { if self.comp.len() < 3 { self.comp.push(n); true } else { false } }
}
impl Time {
    fn add(&mut self, n: i64) -> bool { if self.comp.len() < 4 { self.comp.push(n); true } else { false } }
    fn add_final(&mut self, n: i64) -> bool { if !self.add(n) { return false; } self.comp.resize(4, 0); true }
    fn expecting(&self, n: i64) -> bool {
        match self.comp.len() { 1 => is_minute(n), 2 => is_minute(n), 3 => is_ms(n), _ => false }
    }
}
impl Zone {
    fn set(&mut self, h: i64) { self.sign = Some(if h < 0 { -1 } else { 1 }); self.hour = h.abs(); self.minute = 0; }
    fn is_utc(&self) -> bool { self.hour == 0 && self.minute == 0 }
    fn expecting(&self, n: i64) -> bool { self.hour != NONE && self.minute == NONE && is_minute(n) }
}

fn read_ms(t: Tok) -> i64 {
    let Tok::Num(mut n, len) = t else { return 0 };
    match len { 1 => n *= 100, 2 => n *= 10, l if l > 3 => { for _ in 3..l.min(9) { n /= 10; } } _ => {} }
    n
}

// ParseES5DateTime: None = data invalida; Some(tok) = primo token che il parser legacy deve ancora leggere
fn es5(s: &mut Scan, day: &mut Day, time: &mut Time, tz: &mut Zone) -> Option<Tok> {
    if let Some(sign) = s.peek().sign() {
        let st = s.next();
        if !s.peek().fixed(6) { return Some(st); }
        let y = s.next().num();
        if sign < 0 && y == 0 { return Some(st); }
        day.add(sign * y);
    } else if s.peek().fixed(4) {
        day.add(s.next().num());
    } else {
        return Some(s.next());
    }
    if s.skip('-') {
        if !s.peek().fixed(2) || !is_month(s.peek().num()) { return Some(s.next()); }
        day.add(s.next().num());
        if s.skip('-') {
            if !s.peek().fixed(2) || !is_day(s.peek().num()) { return Some(s.next()); }
            day.add(s.next().num());
        }
    }
    if s.peek() != Tok::Word(Kw::T, 1) {
        if s.peek() != Tok::End { return Some(s.next()); }
    } else {
        s.next();
        if !s.peek().fixed(2) || !(0..=24).contains(&s.peek().num()) { return None; }
        let h24 = s.peek().num() == 24;
        time.add(s.next().num());
        if !s.skip(':') { return None; }
        if !s.peek().fixed(2) || !is_minute(s.peek().num()) || (h24 && s.peek().num() > 0) { return None; }
        time.add(s.next().num());
        if s.skip(':') {
            if !s.peek().fixed(2) || !is_minute(s.peek().num()) || (h24 && s.peek().num() > 0) { return None; }
            time.add(s.next().num());
            if s.skip('.') {
                if !matches!(s.peek(), Tok::Num(..)) || (h24 && s.peek().num() > 0) { return None; }
                time.add(read_ms(s.next()));
            }
        }
        if s.peek().is_z() {
            s.next();
            tz.set(0);
        } else if let Some(sign) = s.peek().sign() {
            s.next();
            tz.sign = Some(sign);
            if s.peek().fixed(4) {
                let hm = s.next().num();
                if !is_hour(hm / 100) || !is_minute(hm % 100) { return None; }
                tz.hour = hm / 100; tz.minute = hm % 100;
            } else {
                if !s.peek().fixed(2) || !is_hour(s.peek().num()) { return None; }
                tz.hour = s.next().num();
                if !s.skip(':') { return None; }
                if !s.peek().fixed(2) || !is_minute(s.peek().num()) { return None; }
                tz.minute = s.next().num();
            }
        }
        if s.peek() != Tok::End { return None; }
    }
    // solo data = UTC, data e ora senza fuso = ora locale
    if tz.hour == NONE && time.comp.is_empty() { tz.set(0); }
    day.iso = true;
    Some(Tok::End)
}

fn legacy(s: &mut Scan, first: Tok, day: &mut Day, time: &mut Time, tz: &mut Zone) -> bool {
    let mut read_num = !day.comp.is_empty();
    let mut tok = first;
    while tok != Tok::End {
        match tok {
            Tok::Num(n, _) => {
                read_num = true;
                if s.skip(':') {
                    if s.skip(':') {
                        if !time.comp.is_empty() { return false; }
                        time.add(n); time.add(0);
                    } else {
                        if !time.add(n) { return false; }
                        if s.peek() == Tok::Sym('.') { s.next(); }
                    }
                } else if s.skip('.') && time.expecting(n) {
                    time.add(n);
                    if !matches!(s.peek(), Tok::Num(..)) { return false; }
                    let ms = read_ms(s.next());
                    if ms < 0 { return false; }
                    time.add_final(ms);
                } else if tz.expecting(n) {
                    tz.minute = n;
                } else if time.expecting(n) {
                    time.add_final(n);
                    let p = s.peek();
                    if !(p == Tok::End || p == Tok::Ws || p.is_z() || p.sign().is_some()) { return false; }
                } else {
                    if !day.add(n) { return false; }
                    s.skip('-');
                }
            }
            Tok::Word(kw, _) => match kw {
                Kw::AmPm(v) if !time.comp.is_empty() => time.offset = Some(v),
                Kw::Month(m) => { day.named = Some(m); s.skip('-'); }
                Kw::Tz(v) if read_num => tz.set(v),
                _ => {
                    if read_num { return false; }
                    if matches!(s.peek(), Tok::Num(..)) { return false; }
                }
            },
            Tok::Sym(c) if (c == '+' || c == '-') && ((tz.sign.is_some() && tz.is_utc()) || !time.comp.is_empty()) => {
                tz.sign = Some(if c == '-' { -1 } else { 1 });
                let (mut n, mut len) = (0, 0);
                if let Tok::Num(v, l) = s.peek() { s.next(); n = v; len = l; }
                read_num = true;
                if s.peek() == Tok::Sym(':') { tz.hour = n; tz.minute = NONE; }
                else if len == 1 || len == 2 { tz.hour = n; tz.minute = 0; }
                else if len == 3 || len == 4 { tz.hour = n / 100; tz.minute = n % 100; }
                else { return false; }
            }
            Tok::Sym(c) if (c == '+' || c == '-' || c == ')') && read_num => return false,
            _ => {}
        }
        tok = s.next();
    }
    true
}

// MakeDay: mese e giorno fuori misura scorrono avanti (31 febbraio = 3 marzo), come in JS
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

pub fn date_parse(input: &str) -> f64 {
    let mut s = Scan { t: tokenize(input), i: 0 };
    let (mut day, mut time) = (Day::default(), Time { comp: vec![], offset: None });
    let mut tz = Zone { sign: None, hour: NONE, minute: NONE };
    let Some(next) = es5(&mut s, &mut day, &mut time, &mut tz) else { return f64::NAN };
    if !legacy(&mut s, next, &mut day, &mut time, &mut tz) { return f64::NAN; }
    // DayComposer::Write
    if day.comp.is_empty() { return f64::NAN; }
    day.comp.resize(3, 1);
    let c = &day.comp;
    let (mut year, month, d) = match day.named {
        None if day.iso || !is_day(c[0]) => (c[0], c[1], c[2]),
        None => (c[2], c[0], c[1]),
        Some(m) if !is_day(c[0]) => (c[0], m, c[1]),
        Some(m) => (c[1], m, c[0]),
    };
    if !day.iso {
        if (0..=49).contains(&year) { year += 2000 } else if (50..=99).contains(&year) { year += 1900 }
    }
    if !is_month(month) || !is_day(d) { return f64::NAN; }
    // TimeComposer::Write
    time.comp.resize(4, 0);
    let (mut h, mi, se, ms) = (time.comp[0], time.comp[1], time.comp[2], time.comp[3]);
    if let Some(off) = time.offset {
        if !(0..=12).contains(&h) { return f64::NAN; }
        h = h % 12 + off;
    }
    if !(is_hour(h) && is_minute(mi) && is_minute(se) && is_ms(ms)) && !(h == 24 && mi == 0 && se == 0 && ms == 0) {
        return f64::NAN;
    }
    let local = (days_from_civil(year, month, d) * 86_400_000 + h * 3_600_000 + mi * 60_000 + se * 1000 + ms) as f64;
    let utc = match tz.sign {
        Some(sign) => {
            let (hh, mm) = (if tz.hour == NONE { 0 } else { tz.hour }, if tz.minute == NONE { 0 } else { tz.minute });
            local - (sign * (hh * 3600 + mm * 60)) as f64 * 1000.0
        }
        None => {
            if local.abs() > 8.64e15 + 864e5 { return f64::NAN; }
            // anni oltre chrono (±262143): stesso calendario 400 anni per volta, il fuso si legge lì
            const CYCLE: i64 = 146_097 * 86_400_000;
            let fits = chrono::DateTime::from_timestamp_millis(local as i64).is_some();
            let shift = if fits { 0 } else { (local as i64 - 1_767_225_600_000).div_euclid(CYCLE) * CYCLE };
            let Some(naive) = chrono::DateTime::from_timestamp_millis(local as i64 - shift).map(|t| t.naive_utc()) else { return f64::NAN };
            match to_utc_local(naive) { Some(v) => v + shift as f64, None => return f64::NAN }
        }
    };
    if utc.abs() > 8.64e15 { f64::NAN } else { utc }
}

// ToUTC di V8 (ICU, UCAL_TZ_LOCAL_FORMER): ora doppia o inesistente = vale il fuso di prima del cambio.
fn to_utc_local(naive: NaiveDateTime) -> Option<f64> {
    let off = |n: NaiveDateTime| Local.offset_from_utc_datetime(&n).local_minus_utc() as i64;
    let l = naive.and_utc().timestamp_millis();
    let (before, after) = (off(naive - chrono::Duration::hours(14)), off(naive + chrono::Duration::hours(14)));
    let fits = |o: i64| chrono::DateTime::from_timestamp_millis(l - o * 1000).is_some_and(|t| off(t.naive_utc()) == o);
    let o = if fits(before) || !fits(after) { before } else { after };
    Some((l - o * 1000) as f64)
}

#[cfg(test)]
mod tests {
    // Tabella scritta da Node (TZ=Europe/Rome, tz-fixed: test): node tests/date-parse-cases.mjs > tests/date-parse-cases.json.
    // DATEP_CASES=<file> per provarne un'altra (fuzz).
    #[test]
    fn matches_v8() {
        // stesso lucchetto di fuso.rs: un altro test non rimette il vecchio TZ sotto questo
        let _g = crate::fuso::LIBC_TZ.lock().unwrap_or_else(|e| e.into_inner());
        // tz-fixed: test, la tabella di Node è scritta con questo fuso
        unsafe { std::env::set_var("TZ", "Europe/Rome") };
        let text = std::env::var("DATEP_CASES").map_or_else(|_| include_str!("../tests/date-parse-cases.json").to_string(), |f| std::fs::read_to_string(f).unwrap());
        let cases: Vec<(String, Option<f64>)> = serde_json::from_str(&text).unwrap();
        let bad: Vec<String> = cases.iter().filter_map(|(s, want)| {
            let got = super::date_parse(s);
            let ok = match want { None => got.is_nan(), Some(w) => got == *w };
            (!ok).then(|| format!("{s:?}: JS {want:?}, Rust {got}"))
        }).collect();
        assert!(bad.is_empty(), "{} su {} diversi:\n{}", bad.len(), cases.len(), bad.join("\n"));
    }
}
