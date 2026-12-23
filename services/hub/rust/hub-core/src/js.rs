//! Semantica JS che il codice dell'hub dà per scontata: Number(), verità, String(), Math.round, sort stabile.
//! Il porting legge e scrive serde_json::Value così com'è: le righe del ritmo portano campi che il gate non conosce.
use serde_json::{Map, Number, Value};

pub type Obj = Map<String, Value>;

/// `v?.[key]` su un valore qualunque: None = undefined.
pub fn get<'a>(v: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    v.and_then(|x| x.as_object()).and_then(|o| o.get(key))
}

/// Number(v): undefined → NaN, null → 0.
pub fn num(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => str_to_num(s),
        Some(Value::Array(a)) => match a.len() {
            0 => 0.0,
            1 => num(Some(&Value::String(to_str(a.first())))),
            _ => f64::NAN,
        },
        Some(Value::Object(_)) => f64::NAN,
    }
}

fn str_to_num(s: &str) -> f64 {
    let t = s.trim();
    if t.is_empty() {
        return 0.0;
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    // Rust accetta «inf» e «nan», JS no
    if t.chars().any(|c| c.is_ascii_alphabetic() && c != 'e' && c != 'E') {
        if let Some(h) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
            return i64::from_str_radix(h, 16).map(|n| n as f64).unwrap_or(f64::NAN);
        }
        return f64::NAN;
    }
    t.parse::<f64>().unwrap_or(f64::NAN)
}

pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `v == null`: undefined o null.
pub fn nullish(v: Option<&Value>) -> bool {
    matches!(v, None | Some(Value::Null))
}

/// `a || b` sui valori: il primo vero, altrimenti l'ultimo.
pub fn or<'a>(a: Option<&'a Value>, b: Option<&'a Value>) -> Option<&'a Value> {
    if truthy(a) { a } else { b }
}

/// String(v), anche dentro un template.
pub fn to_str(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => fmt_num(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a.iter().map(|x| if x.is_null() { String::new() } else { to_str(Some(x)) }).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

/// Number#toString per i valori che l'hub produce (niente notazione esponenziale sotto 1e21).
pub fn fmt_num(f: f64) -> String {
    if f.is_nan() {
        return "NaN".into();
    }
    if f.is_infinite() {
        return if f > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    if f == 0.0 {
        return "0".into();
    }
    if f.fract() == 0.0 && f.abs() < 1e21 {
        return format!("{f:.0}");
    }
    format!("{f}")
}

/// Un numero come lo scrive JSON.stringify: NaN e infiniti diventano null, gli interi senza «.0».
pub fn n(f: f64) -> Value {
    if !f.is_finite() {
        return Value::Null;
    }
    if f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 {
        return Value::from(f as i64);
    }
    Number::from_f64(f).map(Value::Number).unwrap_or(Value::Null)
}

/// Math.round: la metà va verso +∞.
pub fn round(x: f64) -> f64 {
    if !x.is_finite() {
        return x;
    }
    let f = x.floor();
    if x - f >= 0.5 { f + 1.0 } else { f }
}

/// Math.max/min a due: NaN vince (f64::max lo ignorerebbe).
pub fn max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() { f64::NAN } else { a.max(b) }
}
pub fn min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() { f64::NAN } else { a.min(b) }
}

/// `a === b` fra valori primitivi (undefined compreso).
pub fn strict_eq(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(Value::Number(x)), Some(Value::Number(y))) => x.as_f64() == y.as_f64(),
        (Some(x), Some(y)) => x == y && !x.is_object() && !x.is_array(),
        _ => false,
    }
}

pub fn is_str(v: Option<&Value>, s: &str) -> bool {
    matches!(v, Some(Value::String(x)) if x == s)
}

/// Unità UTF-16 di una stringa, contando il segnaposto come la mezza coppia che rappresenta.
fn units16(s: &str) -> Vec<u16> {
    let mut v = Vec::with_capacity(s.len());
    for c in s.chars() {
        match lone_unit(c) { Some(u) => v.push(u), None => { let mut b = [0u16; 2]; v.extend_from_slice(c.encode_utf16(&mut b)); } }
    }
    v
}

/// String#slice(0, n): conta in unità UTF-16, come JS; una coppia tagliata a metà lascia il suo surrogato isolato.
pub fn slice16(s: &str, n: usize) -> String {
    let units = units16(s);
    char::decode_utf16(units.into_iter().take(n))
        .map(|r| r.unwrap_or_else(|e| lone_char(e.unpaired_surrogate())))
        .collect()
}

pub fn len16(s: &str) -> usize {
    units16(s).len()
}

/// Array#sort con comparatore numerico: il TimSort di V8 (v8sort.rs), così anche un ordine incoerente
/// (NaN dal comparatore) esce identico a quello di Node.
pub fn sort_by<T: Clone>(v: &mut [T], cmp: impl Fn(&T, &T) -> f64) {
    crate::v8sort::sort(v, cmp)
}

/// `a || b` su due differenze del comparatore: 0 e NaN passano alla seconda.
pub fn or_cmp(a: f64, b: f64) -> f64 {
    if a != 0.0 && !a.is_nan() { a } else { b }
}

/// Date.parse di V8 (ES5/ISO e poi il parser legacy): sta in datep.rs.
pub fn date_parse(s: &str) -> f64 {
    crate::datep::date_parse(s)
}

// Surrogati isolati. JS taglia le stringhe in unità UTF-16 e può lasciare mezza coppia (title.slice(0, 200) dentro
// un'emoji); JSON.stringify la scrive come «\ud83d». Una String di Rust non la può tenere: qui la mezza coppia vive
// come carattere del piano 15 ad uso privato (U+F0000 + unità - 0xD800) e torna escape all'uscita.
const LONE_BASE: u32 = 0xF0000;

fn lone_char(unit: u16) -> char {
    char::from_u32(LONE_BASE + u32::from(unit - 0xD800)).unwrap()
}

fn lone_unit(c: char) -> Option<u16> {
    let v = c as u32;
    (LONE_BASE..LONE_BASE + 0x800).contains(&v).then(|| (v - LONE_BASE) as u16 + 0xD800)
}

/// Testo JSON in ingresso: ogni «\uD8xx» senza la sua metà diventa il carattere segnaposto, così serde lo accetta.
pub fn lone_in(text: &str) -> std::borrow::Cow<'_, str> {
    if !text.contains("\\u") {
        return text.into();
    }
    let b = text.as_bytes();
    let hex = |i: usize| -> Option<u16> { text.get(i..i + 4).and_then(|h| u16::from_str_radix(h, 16).ok()) };
    let esc = |i: usize| -> Option<u16> { (b.get(i) == Some(&b'\\') && b.get(i + 1) == Some(&b'u')).then(|| hex(i + 2)).flatten() };
    let (mut out, mut i, mut last) = (String::with_capacity(text.len()), 0, 0);
    while i < b.len() {
        if b[i] != b'\\' { i += 1; continue; }
        let Some(u) = esc(i) else { i += 2; continue };
        let lone = match u {
            0xD800..=0xDBFF => !esc(i + 6).is_some_and(|l| (0xDC00..=0xDFFF).contains(&l)),
            0xDC00..=0xDFFF => true,
            _ => false,
        };
        if lone {
            out.push_str(&text[last..i]);
            out.push(lone_char(u));
            last = i + 6;
        } else if (0xD800..=0xDBFF).contains(&u) {
            i += 6; // la coppia intera resta a serde
        }
        i += 6;
    }
    out.push_str(&text[last..]);
    out.into()
}

/// Testo JSON in uscita: il segnaposto torna «\udXXX», come lo scriverebbe JSON.stringify.
pub fn lone_out(text: String) -> String {
    if !text.chars().any(|c| lone_unit(c).is_some()) {
        return text;
    }
    text.chars().fold(String::with_capacity(text.len()), |mut o, c| {
        match lone_unit(c) { Some(u) => o.push_str(&format!("\\u{u:04x}")), None => o.push(c) }
        o
    })
}

/// JSON.parse e JSON.stringify con i surrogati isolati di JS.
pub fn parse_json(text: &str) -> serde_json::Result<Value> {
    serde_json::from_str(&lone_in(text))
}
pub fn stringify(v: &Value) -> String {
    lone_out(v.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn js_basics() {
        assert_eq!(fmt_num(17.1), "17.1");
        assert_eq!(fmt_num(42.0), "42");
        assert_eq!(round(2.5), 3.0);
        assert_eq!(round(-2.5), -2.0);
        assert!(num(None).is_nan());
        assert_eq!(num(Some(&Value::Null)), 0.0);
        assert_eq!(date_parse("2026-11-05T09:00:00Z"), 1_793_869_200_000.0);
        assert!(date_parse("domani").is_nan());
        // mezza emoji: resta escape, come in JS
        let cut = slice16("ab\u{1F600}", 3);
        assert_eq!(stringify(&Value::String(cut.clone())), "\"ab\\ud83d\"");
        assert_eq!(parse_json("\"ab\\ud83d\"").unwrap(), Value::String(cut));
        assert_eq!(parse_json("\"\\ud83d\\ude00\"").unwrap(), Value::String("\u{1F600}".into()));
        assert_eq!(stringify(&parse_json("\"x\\\\ud83d\"").unwrap()), "\"x\\\\ud83d\"");
    }
}
