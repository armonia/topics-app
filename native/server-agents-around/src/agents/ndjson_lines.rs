//! Arbitrary byte chunks folded into NDJSON lines, in linear time
//! (`scripts/lib/bridge/ndjson-lines.ts`).

/// Offsets are counted on the decoded text, as the source does: a byte that is
/// not UTF-8 becomes U+FFFD and counts three.
pub struct LineFolder {
    /// The bytes of a character cut at a chunk edge.
    partial: Vec<u8>,
    carry: String,
    /// Absolute offset of the first byte of `carry`.
    cursor: u64,
}

impl LineFolder {
    pub fn new(start_offset: u64) -> Self {
        Self { partial: Vec::new(), carry: String::new(), cursor: start_offset }
    }

    fn decode(&mut self, chunk: &[u8]) {
        self.partial.extend_from_slice(chunk);
        let bytes = std::mem::take(&mut self.partial);
        let mut rest = bytes.as_slice();
        loop {
            match std::str::from_utf8(rest) {
                Ok(s) => return self.carry.push_str(s),
                Err(e) => {
                    let (good, bad) = rest.split_at(e.valid_up_to());
                    self.carry.push_str(&String::from_utf8_lossy(good));
                    match e.error_len() {
                        Some(n) => {
                            self.carry.push('\u{fffd}');
                            rest = &bad[n..];
                        }
                        None => {
                            self.partial = bad.to_vec();
                            return;
                        }
                    }
                }
            }
        }
    }

    /// Calls `on_line(line, end_offset, start_offset)` for every line completed by `chunk`.
    pub fn fold(&mut self, chunk: &[u8], mut on_line: impl FnMut(&str, u64, u64)) {
        let searched = self.carry.len();
        self.decode(chunk);
        if !self.carry[searched..].contains('\n') {
            return;
        }
        let text = std::mem::take(&mut self.carry);
        let mut start = 0;
        while let Some(nl) = text[start..].find('\n').map(|n| start + n) {
            let line = &text[start..nl];
            let line_start = self.cursor;
            self.cursor += line.len() as u64 + 1;
            on_line(line, self.cursor, line_start);
            start = nl + 1;
        }
        self.carry = text[start..].to_string();
    }

    /// Delivery restarts somewhere else: what was held is no longer contiguous.
    pub fn reset(&mut self, at_offset: u64) {
        self.carry.clear();
        self.partial.clear();
        self.cursor = at_offset;
    }
}
