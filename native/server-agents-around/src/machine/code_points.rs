//! `server/lib/code-points.ts`: cuts by code point, or by UTF-16 unit without
//! splitting a surrogate pair.

/// The first `max` code points of `s`.
pub fn slice_code_points(s: &str, max: usize) -> &str {
    match s.char_indices().nth(max) {
        Some((end, _)) => &s[..end],
        None => s,
    }
}

/// First `n` UTF-16 units, one less when that would split a pair.
pub fn head_units(s: &str, n: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        units += c.len_utf16();
        if units > n {
            return &s[..i];
        }
    }
    s
}

/// Last `n` UTF-16 units, one less when that would split a pair.
pub fn tail_units(s: &str, n: usize) -> &str {
    let mut units = 0;
    let mut start = s.len();
    for (i, c) in s.char_indices().rev() {
        units += c.len_utf16();
        if units > n {
            break;
        }
        start = i;
    }
    &s[start..]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairs_are_never_split() {
        let s = "a😀b";
        assert_eq!(slice_code_points(s, 2), "a😀");
        assert_eq!(slice_code_points(s, 0), "");
        assert_eq!(head_units(s, 2), "a");
        assert_eq!(head_units(s, 3), "a😀");
        assert_eq!(tail_units(s, 2), "b");
        assert_eq!(tail_units(s, 3), "😀b");
        assert_eq!(tail_units(s, 0), "");
    }
}
