//! Reading an IPv6 address, for the guards that have to decide about one
//! (`server/lib/ipv6.ts`).

use super::js;

/// Dotted-quad text to a 32-bit number, or `None` when it is not one.
pub fn ipv4_to_int(ip: &str) -> Option<u32> {
    let parts: Vec<&str> = ip.split('.').collect();
    if parts.len() != 4 {
        return None;
    }
    let mut n: u32 = 0;
    for part in parts {
        let octet = js::number(part)?;
        if octet.fract() != 0.0 || !(0.0..=255.0).contains(&octet) || (part.len() > 1 && part.starts_with('0')) {
            return None;
        }
        n = (n << 8) | octet as u32;
    }
    Some(n)
}

fn split_dotted(text: &str) -> Option<(&str, &str)> {
    let colon = text.rfind(':')?;
    let (head, tail) = text.split_at(colon + 1);
    let quad: Vec<&str> = tail.split('.').collect();
    let digits = |p: &&str| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit());
    // `.` in the JavaScript pattern does not cross a line terminator.
    (quad.len() == 4 && quad.iter().all(digits) && !head.contains(['\n', '\r', '\u{2028}', '\u{2029}'])).then_some((head, tail))
}

/// The eight 16-bit groups of an IPv6 literal, or `None` when it is not one.
pub fn ipv6_groups(ip: &str) -> Option<Vec<u16>> {
    let lower = ip.to_lowercase();
    let text = lower.strip_prefix('[').unwrap_or(&lower);
    let mut text = text.strip_suffix(']').unwrap_or(text).to_owned();
    if let Some((head, tail)) = split_dotted(&text) {
        let quad = ipv4_to_int(tail)?;
        text = format!("{head}{:x}:{:x}", quad >> 16, quad & 0xffff);
    }
    let halves: Vec<&str> = text.split("::").collect();
    if halves.len() > 2 {
        return None;
    }
    let parse = |part: &str| -> Option<Vec<u16>> {
        if part.is_empty() {
            return Some(Vec::new());
        }
        part.split(':')
            .map(|g| {
                let hex = (1..=4).contains(&g.len()) && g.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
                if hex { u16::from_str_radix(g, 16).ok() } else { None }
            })
            .collect()
    };
    let mut head = parse(halves[0])?;
    let tail = if halves.len() == 2 { parse(halves[1])? } else { Vec::new() };
    let gap = 8isize - head.len() as isize - tail.len() as isize;
    if halves.len() == 2 {
        if gap < 1 {
            return None;
        }
        head.extend(std::iter::repeat_n(0, gap as usize));
    } else if gap != 0 {
        return None;
    }
    head.extend(tail);
    Some(head)
}

/// The IPv4 address an IPv6 literal really dials (`::ffff:0:0/96` only).
pub fn ipv4_mapped_address(groups: &[u16]) -> Option<String> {
    if groups.len() != 8 || groups[..5].iter().any(|g| *g != 0) || groups[5] != 0xffff {
        return None;
    }
    let (high, low) = (groups[6], groups[7]);
    Some(format!("{}.{}.{}.{}", high >> 8, high & 0xff, low >> 8, low & 0xff))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mapped_address_is_read_in_both_spellings() {
        for ip in ["[::ffff:169.254.169.254]", "::FFFF:a9fe:a9fe"] {
            let groups = ipv6_groups(ip).unwrap_or_default();
            assert_eq!(ipv4_mapped_address(&groups).as_deref(), Some("169.254.169.254"));
        }
        assert!(ipv6_groups("1::2::3").is_none());
        assert!(ipv6_groups("1:2:3").is_none());
    }
}
