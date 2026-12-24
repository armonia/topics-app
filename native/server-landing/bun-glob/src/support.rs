//! What `matcher.rs` takes from the rest of Bun.

pub(crate) type Once<T> = std::sync::OnceLock<T>;

pub(crate) mod strings {
    pub(crate) struct Decoded {
        pub code_point: u32,
        pub len: u8,
    }

    /// Bytes of the sequence that `first` starts; 1 for a byte that starts none.
    pub(crate) fn wtf8_byte_sequence_length(first: u8) -> u8 {
        match first {
            0xc0..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf7 => 4,
            _ => 1,
        }
    }

    /// The character `bytes` starts with, U+FFFD where they are not one.
    pub(crate) fn utf8_codepoint_with_fffd(bytes: &[u8]) -> Decoded {
        let first = bytes.first().copied().unwrap_or(0);
        let wanted = usize::from(wtf8_byte_sequence_length(first));
        let read = bytes.get(..wanted).and_then(|one| std::str::from_utf8(one).ok()).and_then(|one| one.chars().next());
        match read {
            Some(c) => Decoded { code_point: u32::from(c), len: wanted as u8 },
            None => Decoded { code_point: 0xfffd, len: 1 },
        }
    }

    pub(crate) fn index_of_char_pos(bytes: &[u8], wanted: u8, from: usize) -> Option<usize> {
        bytes.get(from..)?.iter().position(|b| *b == wanted).map(|at| from + at)
    }

    pub(crate) fn contains_char(bytes: &[u8], wanted: u8) -> bool {
        bytes.contains(&wanted)
    }

    pub(crate) fn index_of_any(bytes: &[u8], wanted: &[u8]) -> Option<usize> {
        bytes.iter().position(|b| wanted.contains(b))
    }

    pub(crate) fn split<'a>(mut rest: &'a [u8], by: &'a [u8]) -> impl Iterator<Item = &'a [u8]> {
        let mut done = false;
        std::iter::from_fn(move || {
            if done {
                return None;
            }
            match rest.windows(by.len().max(1)).position(|w| w == by) {
                Some(at) => {
                    let part = &rest[..at];
                    rest = &rest[at + by.len()..];
                    Some(part)
                }
                None => {
                    done = true;
                    Some(rest)
                }
            }
        })
    }
}
