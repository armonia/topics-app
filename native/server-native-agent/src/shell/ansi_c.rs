//! `$'…'`, port of `decodeAnsiCQuoted`.

use super::{slice, u, U};

fn hex(c: u16) -> bool {
    matches!(c, 48..=57 | 65..=70 | 97..=102)
}

fn octal(c: u16) -> bool {
    matches!(c, 48..=55)
}

fn number(digits: &[u16], radix: u32) -> u64 {
    digits.iter().fold(0u64, |n, &d| {
        n.saturating_mul(radix as u64).saturating_add(char::from_u32(d as u32).and_then(|c| c.to_digit(radix)).unwrap_or(0) as u64)
    })
}

/// The decoded value, where the scan ends and whether the quote was closed.
pub fn decode(source: &[u16], start: usize, limit: usize) -> (U, usize, bool) {
    let limit = limit.min(source.len());
    let at = |i: usize| source.get(i).copied().unwrap_or(0);
    let mut pos = start;
    let mut value = U::new();
    while pos < limit && at(pos) != 39 {
        if at(pos) != 92 || pos + 1 >= limit {
            let run = pos;
            while pos < limit {
                let code = at(pos);
                if code == 39 || (code == 92 && pos + 1 < limit) {
                    break;
                }
                pos += 1;
            }
            value.extend_from_slice(slice(source, run, pos));
            continue;
        }
        let escape_start = pos;
        pos += 1;
        let escaped = at(pos);
        pos += 1;
        match char::from_u32(escaped as u32).unwrap_or('\u{fffd}') {
            'a' => value.push(7),
            'b' => value.push(8),
            'e' | 'E' => value.push(27),
            'f' => value.push(12),
            'n' => value.push(10),
            'r' => value.push(13),
            't' => value.push(9),
            'v' => value.push(11),
            '\\' => value.push(92),
            '\'' => value.push(39),
            '"' => value.push(34),
            '?' => value.push(63),
            '\n' => {}
            'c' => {
                // The closing quote (or end of input) is not an operand: \c stays literal.
                let code = if pos < limit { at(pos) } else { 39 };
                if code == 39 {
                    value.extend_from_slice(slice(source, escape_start, pos));
                    continue;
                }
                pos += 1;
                if code == 92 {
                    let pair = pos < limit && at(pos) == 92;
                    if pair {
                        pos += 1;
                    }
                    value.push(0x1c);
                    if !pair && pos < limit {
                        value.push(at(pos));
                        pos += 1;
                    }
                    continue;
                }
                value.push(if code == 63 { 127 } else { code & 31 });
            }
            c @ ('x' | 'u' | 'U') => {
                let digits = pos;
                let max = if c == 'x' { 2 } else if c == 'u' { 4 } else { 8 };
                while pos < limit && pos - digits < max && hex(at(pos)) {
                    pos += 1;
                }
                if pos == digits {
                    value.push(92);
                    value.push(escaped);
                    continue;
                }
                let n = number(slice(source, digits, pos), 16);
                if n > 0x10_ffff {
                    value.extend_from_slice(slice(source, escape_start, pos));
                } else if n > 0xffff {
                    let n = n - 0x1_0000;
                    value.push(0xd800 + (n >> 10) as u16);
                    value.push(0xdc00 + (n & 0x3ff) as u16);
                } else {
                    value.push(n as u16);
                }
            }
            _ => {
                if !octal(escaped) {
                    value.extend(u("\\"));
                    value.push(escaped);
                    continue;
                }
                while pos < limit && pos - escape_start - 1 < 3 && octal(at(pos)) {
                    pos += 1;
                }
                value.push((number(slice(source, escape_start + 1, pos), 8) & 0xff) as u16);
            }
        }
    }
    let closed = pos < limit;
    if closed {
        pos += 1;
    }
    (value, pos, closed)
}
