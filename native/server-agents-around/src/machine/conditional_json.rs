//! `server/lib/conditional-json.ts`: a JSON answer the client can revalidate.
//! The tag is `Bun.hash` (Zig's Wyhash, seed 0) in base 36, so a client keeps
//! its copy across the two servers.

const SECRET: [u64; 4] = [0xa076_1d64_78bd_642f, 0xe703_7ed1_a0b4_28db, 0x8ebc_6af0_9c88_c6e3, 0x5899_65cc_7537_4cc3];

fn mum(a: u64, b: u64) -> (u64, u64) {
    let x = u128::from(a) * u128::from(b);
    (x as u64, (x >> 64) as u64)
}

fn mix(a: u64, b: u64) -> u64 {
    let (lo, hi) = mum(a, b);
    lo ^ hi
}

/// Little-endian read of `width` bytes at `at`.
fn read(data: &[u8], at: usize, width: usize) -> u64 {
    data.iter().skip(at).take(width).rev().fold(0, |acc, byte| (acc << 8) | u64::from(*byte))
}

fn wyhash(input: &[u8]) -> u64 {
    let len = input.len();
    let seed = mix(SECRET[0], SECRET[1]);
    let mut state = [seed; 3];
    let (a, b) = if len <= 16 {
        if len >= 4 {
            let end = len - 4;
            let quarter = (len >> 3) << 2;
            ((read(input, 0, 4) << 32) | read(input, quarter, 4), (read(input, end, 4) << 32) | read(input, end - quarter, 4))
        } else if len > 0 {
            ((read(input, 0, 1) << 16) | (read(input, len >> 1, 1) << 8) | read(input, len - 1, 1), 0)
        } else {
            (0, 0)
        }
    } else {
        let mut at = 0;
        if len >= 48 {
            while at + 48 < len {
                for (i, lane) in state.iter_mut().enumerate() {
                    let a = read(input, at + 16 * i, 8);
                    let b = read(input, at + 16 * i + 8, 8);
                    *lane = mix(a ^ SECRET[i + 1], b ^ *lane);
                }
                at += 48;
            }
            state[0] ^= state[1] ^ state[2];
        }
        while at + 16 < len {
            state[0] = mix(read(input, at, 8) ^ SECRET[1], read(input, at + 8, 8) ^ state[0]);
            at += 16;
        }
        (read(input, len - 16, 8), read(input, len - 8, 8))
    };
    let (a, b) = mum(a ^ SECRET[1], b ^ state[0]);
    mix(a ^ SECRET[0] ^ len as u64, b ^ SECRET[1])
}

fn base36(mut n: u64) -> String {
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit((n % 36) as u32, 36).unwrap_or('0'));
        n /= 36;
        if n == 0 {
            break;
        }
    }
    digits.iter().rev().collect()
}

/// The ETag of a body. A caller that hands out the same body again keeps it.
pub fn etag(body: &[u8]) -> String {
    format!("\"{}\"", base36(wyhash(body)))
}

pub struct ConditionalJson {
    pub status: u16,
    pub headers: [(&'static str, String); 4],
    /// Empty for a 304.
    pub body: Option<String>,
}

/// `body` is the stringified data; `if_none_match` the header of the request.
pub fn conditional_json(if_none_match: Option<&str>, body: String) -> ConditionalJson {
    let tag = etag(body.as_bytes());
    let fresh = if_none_match == Some(tag.as_str());
    ConditionalJson {
        status: if fresh { 304 } else { 200 },
        headers: [
            ("Content-Type", "application/json".into()),
            ("Cache-Control", "no-store".into()),
            ("ETag", tag),
            ("Access-Control-Expose-Headers", "ETag".into()),
        ],
        body: (!fresh).then_some(body),
    }
}
