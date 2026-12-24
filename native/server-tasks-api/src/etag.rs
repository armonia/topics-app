//! `Bun.hash(body).toString(36)` of `lib/conditional-json.ts`: Wyhash of the Zig
//! standard library with seed 0, so both servers tag a body alike.

const SECRET: [u64; 4] = [0xa076_1d64_78bd_642f, 0xe703_7ed1_a0b4_28db, 0x8ebc_6af0_9c88_c6e3, 0x5899_65cc_7537_4cc3];

fn mum(a: u64, b: u64) -> (u64, u64) {
    let x = u128::from(a).wrapping_mul(u128::from(b));
    (x as u64, (x >> 64) as u64)
}

fn mix(a: u64, b: u64) -> u64 {
    let (lo, hi) = mum(a, b);
    lo ^ hi
}

/// `n` little-endian bytes from `at`.
fn read(input: &[u8], at: usize, n: usize) -> u64 {
    input.get(at..at + n).map_or(0, |part| part.iter().rev().fold(0, |v, &b| (v << 8) | u64::from(b)))
}

fn wyhash(input: &[u8]) -> u64 {
    let len = input.len();
    let seed = mix(SECRET[0], SECRET[1]);
    let mut state = [seed; 3];
    let (a, b) = if len <= 16 {
        if len >= 4 {
            let (end, quarter) = (len - 4, (len >> 3) << 2);
            ((read(input, 0, 4) << 32) | read(input, quarter, 4), (read(input, end, 4) << 32) | read(input, end - quarter, 4))
        } else if len > 0 {
            ((u64::from(input[0]) << 16) | (u64::from(input[len >> 1]) << 8) | u64::from(input[len - 1]), 0)
        } else {
            (0, 0)
        }
    } else {
        let mut i = 0;
        if len >= 48 {
            while i + 48 < len {
                for (lane, value) in state.iter_mut().enumerate() {
                    let at = i + 16 * lane;
                    *value = mix(read(input, at, 8) ^ SECRET[lane + 1], read(input, at + 8, 8) ^ *value);
                }
                i += 48;
            }
            state[0] ^= state[1] ^ state[2];
        }
        while i + 16 < len {
            state[0] = mix(read(input, i, 8) ^ SECRET[1], read(input, i + 8, 8) ^ state[0]);
            i += 16;
        }
        (read(input, len - 16, 8), read(input, len - 8, 8))
    };
    let (a, b) = mum(a ^ SECRET[1], b ^ state[0]);
    mix(a ^ SECRET[0] ^ len as u64, b ^ SECRET[1])
}

/// The quoted `ETag` of a body.
pub(crate) fn tag(body: &[u8]) -> String {
    let mut n = wyhash(body);
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit((n % 36) as u32, 36).unwrap_or('0'));
        n /= 36;
        if n == 0 {
            break;
        }
    }
    format!("\"{}\"", digits.iter().rev().collect::<String>())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The values `Bun.hash(s).toString(36)` gives, one for each branch of the hash.
    #[test]
    fn tags_are_those_of_bun() {
        let cases = [
            (String::new(), "27k1wwwhf13t"),
            ("a".into(), "mcie3cqm6cz5"),
            ("abcd".into(), "13w92m5xe651v"),
            ("x".repeat(16), "6afk8manhkh9"),
            ("y".repeat(17), "2tmp1hvmkh3gw"),
            ("z".repeat(48), "2o5rewf0bjd63"),
            ("w".repeat(49), "a1v8rzmex5ij"),
            ("v".repeat(200), "2mqv5h7l4rmz1"),
        ];
        for (body, expected) in cases {
            assert_eq!(tag(body.as_bytes()), format!("\"{expected}\""), "{}", body.len());
        }
    }
}
