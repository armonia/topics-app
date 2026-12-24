//! `server/phone-sim/bplist.ts`: the minimal binary plist codec of the WebKit
//! Remote Inspector protocol.

#[derive(Debug, Clone, PartialEq)]
pub enum Plist {
    Null,
    Bool(bool),
    /// A JavaScript number.
    Number(f64),
    Data(Vec<u8>),
    String(String),
    Array(Vec<Plist>),
    Dict(Vec<(String, Plist)>),
}

impl Plist {
    pub fn get(&self, key: &str) -> Option<&Plist> {
        match self {
            Plist::Dict(d) => d.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Plist::String(s) => Some(s),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlistError(pub String);

impl std::fmt::Display for PlistError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for PlistError {}

fn error<T>(message: &str) -> Result<T, PlistError> {
    Err(PlistError(message.to_owned()))
}

enum Node<'a> {
    Leaf(&'a Plist),
    Key(&'a str),
    Container { dictionary: bool, refs: Vec<usize> },
}

/// The key order of a JavaScript object: array indexes first, ascending.
fn object_order(d: &[(String, Plist)]) -> Vec<&(String, Plist)> {
    let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
    let mut out: Vec<_> = d.iter().collect();
    out.sort_by_key(|(k, _)| index(k).map_or((1, 0), |n| (0, n)));
    out
}

fn walk<'a>(v: &'a Plist, nodes: &mut Vec<Node<'a>>) -> usize {
    let id = nodes.len();
    match v {
        Plist::Array(a) => {
            nodes.push(Node::Leaf(&Plist::Null));
            let refs = a.iter().map(|x| walk(x, nodes)).collect();
            nodes[id] = Node::Container { dictionary: false, refs };
        }
        Plist::Dict(d) => {
            nodes.push(Node::Leaf(&Plist::Null));
            let (mut keys, mut values) = (Vec::new(), Vec::new());
            for (k, x) in object_order(d) {
                keys.push(nodes.len());
                nodes.push(Node::Key(k));
                values.push(walk(x, nodes));
            }
            keys.append(&mut values);
            nodes[id] = Node::Container { dictionary: true, refs: keys };
        }
        _ => nodes.push(Node::Leaf(v)),
    }
    id
}

fn head(out: &mut Vec<u8>, tag: u8, len: usize) -> Result<(), PlistError> {
    if len < 15 {
        out.push(tag << 4 | len as u8);
        return Ok(());
    }
    out.push(tag << 4 | 0xf);
    if len < 256 {
        out.extend([0x10, len as u8]);
    } else {
        let n = u16::try_from(len).map_err(|_| PlistError("object too long".into()))?;
        out.push(0x11);
        out.extend(n.to_be_bytes());
    }
    Ok(())
}

fn string(out: &mut Vec<u8>, s: &str) -> Result<(), PlistError> {
    if s.is_ascii() {
        head(out, 0x5, s.len())?;
        out.extend_from_slice(s.as_bytes());
    } else {
        let units: Vec<u16> = s.encode_utf16().collect();
        head(out, 0x6, units.len())?;
        units.iter().for_each(|u| out.extend(u.to_be_bytes()));
    }
    Ok(())
}

/// `encodeProperties`.
pub fn encode(root: &Plist) -> Result<Vec<u8>, PlistError> {
    let mut nodes = Vec::new();
    walk(root, &mut nodes);
    if nodes.len() > usize::from(u16::MAX) + 1 {
        return error("too many objects");
    }
    let wide = nodes.len() > 255;
    let mut out = b"bplist00".to_vec();
    let mut offsets = Vec::with_capacity(nodes.len());
    for node in &nodes {
        offsets.push(out.len());
        match node {
            Node::Key(k) => string(&mut out, k)?,
            Node::Container { dictionary, refs } => {
                if *dictionary {
                    head(&mut out, 0xd, refs.len() / 2)?;
                } else {
                    head(&mut out, 0xa, refs.len())?;
                }
                for r in refs {
                    if wide {
                        out.extend((*r as u16).to_be_bytes());
                    } else {
                        out.push(*r as u8);
                    }
                }
            }
            Node::Leaf(v) => match v {
                Plist::String(s) => string(&mut out, s)?,
                Plist::Bool(b) => out.push(if *b { 0x09 } else { 0x08 }),
                Plist::Number(n) => {
                    let integer = n.is_finite() && n.fract() == 0.0;
                    if integer && *n >= 0.0 && *n < 4_294_967_296.0 {
                        out.push(0x12);
                        out.extend((*n as u32).to_be_bytes());
                    } else if integer {
                        if !(-9_223_372_036_854_775_808.0..9_223_372_036_854_775_808.0).contains(n) {
                            return error("integer out of range");
                        }
                        out.push(0x13);
                        out.extend((*n as i64).to_be_bytes());
                    } else {
                        out.push(0x23);
                        out.extend(n.to_be_bytes());
                    }
                }
                Plist::Data(d) => {
                    head(&mut out, 0x4, d.len())?;
                    out.extend_from_slice(d);
                }
                // Bun parity (defect): `null` comes out as an empty dictionary.
                _ => out.push(0xd0),
            },
        }
    }
    let table_at = out.len();
    let offset_size: u8 = if table_at < 256 {
        1
    } else if table_at < 65536 {
        2
    } else {
        4
    };
    for o in &offsets {
        out.extend_from_slice(&(*o as u32).to_be_bytes()[4 - usize::from(offset_size)..]);
    }
    let mut trailer = [0u8; 32];
    trailer[6] = offset_size;
    trailer[7] = if wide { 2 } else { 1 };
    trailer[8..16].copy_from_slice(&(nodes.len() as u64).to_be_bytes());
    trailer[24..32].copy_from_slice(&(table_at as u64).to_be_bytes());
    out.extend(trailer);
    Ok(out)
}

/// Deepest nesting and most objects a message may expand to. The bytes come
/// from another process: a self referencing object must not take the server down.
const MAX_DEPTH: usize = 64;
const MAX_NODES: usize = 100_000;
const MAX_EXPANDED_BYTES: usize = 64 * 1024 * 1024;

struct Decoder<'a> {
    bytes: &'a [u8],
    table_at: usize,
    offset_size: usize,
    ref_size: usize,
    nodes: usize,
    expanded: usize,
}

const TRUNCATED: &str = "truncated plist";

impl<'a> Decoder<'a> {
    fn uint(&self, at: usize, size: usize) -> Result<usize, PlistError> {
        if size > 8 {
            return error(TRUNCATED);
        }
        let end = at.checked_add(size).filter(|e| *e <= self.bytes.len());
        let Some(end) = end else { return error(TRUNCATED) };
        let n = self.bytes[at..end].iter().fold(0u64, |n, b| n << 8 | u64::from(*b));
        usize::try_from(n).map_err(|_| PlistError(TRUNCATED.into()))
    }

    fn fixed<const N: usize>(&self, at: usize) -> Result<[u8; N], PlistError> {
        at.checked_add(N)
            .and_then(|end| self.bytes.get(at..end))
            .and_then(|s| s.try_into().ok())
            .ok_or_else(|| PlistError(TRUNCATED.into()))
    }

    /// Length of a variable object and where its content starts.
    fn length(&self, at: usize) -> Result<(usize, usize), PlistError> {
        let low = usize::from(self.fixed::<1>(at)?[0] & 0xf);
        if low != 0xf {
            return Ok((low, at + 1));
        }
        let size = 1usize << (self.fixed::<1>(at + 1)?[0] & 0xf);
        Ok((self.uint(at + 2, size)?, at + 2 + size))
    }

    /// `subarray`, which clamps instead of failing.
    fn slice(&mut self, start: usize, len: usize) -> Result<&'a [u8], PlistError> {
        let start = start.min(self.bytes.len());
        let end = start.saturating_add(len).min(self.bytes.len());
        self.expanded += end - start;
        if self.expanded > MAX_EXPANDED_BYTES {
            return error("plist too large");
        }
        Ok(&self.bytes[start..end])
    }

    fn parse(&mut self, i: usize, depth: usize) -> Result<Plist, PlistError> {
        self.nodes += 1;
        if depth > MAX_DEPTH || self.nodes > MAX_NODES {
            return error("plist too deep or too large");
        }
        let entry = i.checked_mul(self.offset_size).and_then(|o| o.checked_add(self.table_at));
        let Some(entry) = entry else { return error(TRUNCATED) };
        let at = self.uint(entry, self.offset_size)?;
        let byte = self.fixed::<1>(at)?[0];
        let (tag, low) = (byte >> 4, byte & 0xf);
        Ok(match tag {
            0x0 => match low {
                9 => Plist::Bool(true),
                8 => Plist::Bool(false),
                _ => Plist::Null,
            },
            0x1 => {
                let size = 1usize << low;
                if size > 6 {
                    Plist::Number(i64::from_be_bytes(self.fixed(at + 1)?) as f64)
                } else {
                    Plist::Number(self.uint(at + 1, size)? as f64)
                }
            }
            0x2 if low != 3 => Plist::Number(f64::from(f32::from_be_bytes(self.fixed(at + 1)?))),
            0x2 | 0x3 => Plist::Number(f64::from_be_bytes(self.fixed(at + 1)?)),
            0x4 => {
                let (len, start) = self.length(at)?;
                Plist::Data(self.slice(start, len)?.to_vec())
            }
            0x5 => {
                let (len, start) = self.length(at)?;
                // Node's "ascii" drops the high bit.
                Plist::String(self.slice(start, len)?.iter().map(|b| char::from(b & 0x7f)).collect())
            }
            0x6 => {
                let (len, start) = self.length(at)?;
                let raw = self.slice(start, len.saturating_mul(2))?;
                if raw.len() % 2 != 0 {
                    return error("Buffer size must be a multiple of 16-bits");
                }
                let units = raw.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]]));
                Plist::String(char::decode_utf16(units).map(|c| c.unwrap_or('\u{fffd}')).collect())
            }
            0x8 => {
                let raw = self.slice(at + 1, usize::from(low) + 1)?;
                Plist::String(raw.iter().map(|b| format!("{b:02x}")).collect())
            }
            0xa | 0xc => {
                let (len, start) = self.length(at)?;
                if len > MAX_NODES {
                    return error("plist too deep or too large");
                }
                let mut out = Vec::new();
                for k in 0..len {
                    let child = self.uint(start + k * self.ref_size, self.ref_size)?;
                    out.push(self.parse(child, depth + 1)?);
                }
                Plist::Array(out)
            }
            0xd => {
                let (len, start) = self.length(at)?;
                if len > MAX_NODES {
                    return error("plist too deep or too large");
                }
                let mut out: Vec<(String, Plist)> = Vec::new();
                let mut positions = std::collections::HashMap::new();
                for k in 0..len {
                    let key = self.uint(start + k * self.ref_size, self.ref_size)?;
                    let key = match self.parse(key, depth + 1)? {
                        Plist::String(s) => s,
                        Plist::Bool(b) => b.to_string(),
                        Plist::Number(n) => n.to_string(),
                        _ => return error("unsupported plist key"),
                    };
                    let value = self.uint(start + (len + k) * self.ref_size, self.ref_size)?;
                    let value = self.parse(value, depth + 1)?;
                    match positions.get(&key) {
                        Some(&p) => {
                            let p: usize = p;
                            out[p].1 = value;
                        }
                        None => {
                            positions.insert(key.clone(), out.len());
                            out.push((key, value));
                        }
                    }
                }
                Plist::Dict(out)
            }
            _ => return Err(PlistError(format!("unsupported plist tag {tag:x}"))),
        })
    }
}

/// `decodeProperties`.
pub fn decode(bytes: &[u8]) -> Result<Plist, PlistError> {
    if !bytes.starts_with(b"bplist00") {
        return error("not a binary plist");
    }
    let Some(trailer) = bytes.len().checked_sub(32) else { return error(TRUNCATED) };
    let mut d = Decoder { bytes, table_at: 0, offset_size: 0, ref_size: 0, nodes: 0, expanded: 0 };
    d.offset_size = d.uint(trailer + 6, 1)?;
    d.ref_size = d.uint(trailer + 7, 1)?;
    let top = d.uint(trailer + 16, 8)?;
    d.table_at = d.uint(trailer + 24, 8)?;
    d.parse(top, 0)
}
