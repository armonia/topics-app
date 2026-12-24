//! WebSocket framing (RFC 6455) with per-message deflate (RFC 7692), no transport.
//!
//! Every choice a client can see is Bun's, measured on the running server:
//! the extension is accepted without context takeover on either side and declined
//! when the client asks for a smaller server window; a frame over the payload
//! limit or a client frame without a mask drops the connection with no close
//! frame.

use base64::Engine;
use bytes::{Buf, BufMut, Bytes, BytesMut};
use flate2::{Compress, Compression, Decompress, FlushCompress, FlushDecompress, Status};
use sha1::{Digest, Sha1};

/// `maxPayloadLength` of `WS_TRANSPORT_OPTIONS`.
pub const MAX_CLIENT_MESSAGE: usize = 1024 * 1024;

pub const TEXT: u8 = 0x1;
pub const BINARY: u8 = 0x2;
pub const CLOSE: u8 = 0x8;
pub const PING: u8 = 0x9;
pub const PONG: u8 = 0xa;

pub const EXTENSION_RESPONSE: &str = "permessage-deflate; client_no_context_takeover; server_no_context_takeover";

/// `Sec-WebSocket-Accept` for a `Sec-WebSocket-Key`.
pub fn accept_key(key: &[u8]) -> String {
    let mut hash = Sha1::new();
    hash.update(key);
    hash.update(b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
    base64::engine::general_purpose::STANDARD.encode(hash.finalize())
}

/// Whether the client's `Sec-WebSocket-Extensions` offer is one Bun accepts.
pub fn accepts_deflate(offer: &str) -> bool {
    offer.split(',').any(|one| {
        let mut params = one.split(';').map(str::trim);
        params.next() == Some("permessage-deflate") && !params.any(|p| p.starts_with("server_max_window_bits"))
    })
}

pub fn deflate(payload: &[u8]) -> Option<Vec<u8>> {
    let mut compressor = Compress::new(Compression::default(), false);
    let mut out = Vec::with_capacity(payload.len() / 2 + 64);
    loop {
        let consumed = compressor.total_in() as usize;
        compressor.compress_vec(payload.get(consumed..)?, &mut out, FlushCompress::Sync).ok()?;
        // A sync flush is complete once it leaves room in the output.
        if compressor.total_in() as usize == payload.len() && out.len() < out.capacity() {
            break;
        }
        out.reserve(out.capacity().max(64));
    }
    // The `00 00 ff ff` of the sync flush is implied on the wire.
    out.truncate(out.len().checked_sub(4)?);
    Some(out)
}

/// `None` when the data is not deflate or grows past `limit`.
fn inflate(payload: &[u8], limit: usize) -> Option<Vec<u8>> {
    let mut input = payload.to_vec();
    input.extend_from_slice(&[0, 0, 0xff, 0xff]);
    let mut inflater = Decompress::new(false);
    let mut out = Vec::with_capacity(input.len().saturating_mul(2).clamp(64, 64 * 1024));
    loop {
        let (before_in, before_out) = (inflater.total_in(), out.len());
        let status = inflater.decompress_vec(input.get(before_in as usize..)?, &mut out, FlushDecompress::Sync).ok()?;
        if out.len() > limit {
            return None;
        }
        if status == Status::StreamEnd || (inflater.total_in() as usize == input.len() && out.len() < out.capacity()) {
            return Some(out);
        }
        if inflater.total_in() == before_in && out.len() == before_out && out.len() < out.capacity() {
            return None;
        }
        out.reserve(out.capacity().max(64));
    }
}

/// One whole, unfragmented frame. `mask` is set by the side that is a client.
pub fn encode(opcode: u8, payload: &[u8], compressed: bool, mask: bool) -> Bytes {
    let mut out = BytesMut::with_capacity(payload.len() + 14);
    out.put_u8(0x80 | if compressed { 0x40 } else { 0 } | opcode);
    let masked = if mask { 0x80 } else { 0 };
    match payload.len() {
        len @ 0..=125 => out.put_u8(masked | len as u8),
        len @ 126..=0xffff => {
            out.put_u8(masked | 126);
            out.put_u16(len as u16);
        }
        len => {
            out.put_u8(masked | 127);
            out.put_u64(len as u64);
        }
    }
    // An all-zero mask is a legal key and leaves the payload as it is.
    if mask {
        out.put_u32(0);
    }
    out.put_slice(payload);
    out.freeze()
}

pub fn close_frame(code: u16, reason: &str, mask: bool) -> Bytes {
    // 1005 means "no status": it is never written.
    if code == 1005 {
        return encode(CLOSE, &[], false, mask);
    }
    let mut payload = code.to_be_bytes().to_vec();
    let mut end = reason.len().min(123);
    while !reason.is_char_boundary(end) {
        end -= 1;
    }
    payload.extend_from_slice(&reason.as_bytes()[..end]);
    encode(CLOSE, &payload, false, mask)
}

#[derive(Debug, PartialEq)]
pub enum Message {
    /// Text and binary alike: the app socket reads both as UTF-8.
    Data(Vec<u8>),
    Ping(Vec<u8>),
    Pong,
    Close(u16, String),
}

/// A frame that ends the connection; the text is what Bun reports for it.
#[derive(Debug, PartialEq)]
pub struct Violation(pub &'static str);

/// Reads messages out of a growing buffer, so a cancelled read loses nothing.
pub struct Decoder {
    pub buffer: BytesMut,
    /// The peer must mask: it is a client.
    require_mask: bool,
    deflate: bool,
    limit: usize,
    fragments: Vec<u8>,
    /// Opcode and compression bit of the message being reassembled.
    open: Option<(u8, bool)>,
}

impl Decoder {
    pub fn new(require_mask: bool, deflate: bool, limit: usize) -> Self {
        Self { buffer: BytesMut::new(), require_mask, deflate, limit, fragments: Vec::new(), open: None }
    }

    /// The next whole message, `None` when more bytes are needed.
    pub fn next_message(&mut self) -> Result<Option<Message>, Violation> {
        const PROTOCOL: Violation = Violation("Received invalid WebSocket frame");
        const TOO_BIG: Violation = Violation("Received too big message");
        loop {
            let Some(&[first, second]) = self.buffer.first_chunk::<2>() else { return Ok(None) };
            let (fin, rsv, opcode) = (first & 0x80 != 0, first & 0x70, first & 0x0f);
            let masked = second & 0x80 != 0;
            if self.require_mask && !masked {
                return Err(Violation("Received an incorrectly masked frame"));
            }
            let (length, mut header) = match second & 0x7f {
                126 => match self.buffer.get(2..4) {
                    Some(b) => (u64::from(u16::from_be_bytes([b[0], b[1]])), 4),
                    None => return Ok(None),
                },
                127 => match self.buffer.get(2..10).and_then(|b| <[u8; 8]>::try_from(b).ok()) {
                    Some(b) => (u64::from_be_bytes(b), 10),
                    None => return Ok(None),
                },
                short => (u64::from(short), 2),
            };
            let control = opcode >= CLOSE;
            if control && (!fin || length > 125 || rsv != 0) {
                return Err(PROTOCOL);
            }
            if !control && length > (self.limit - self.fragments.len().min(self.limit)) as u64 {
                return Err(TOO_BIG);
            }
            let mask = if masked {
                let Some(key) = self.buffer.get(header..header + 4).and_then(|b| <[u8; 4]>::try_from(b).ok()) else { return Ok(None) };
                header += 4;
                Some(key)
            } else {
                None
            };
            let length = length as usize;
            if self.buffer.len() < header + length {
                return Ok(None);
            }
            self.buffer.advance(header);
            let mut payload = self.buffer.split_to(length);
            if let Some(key) = mask {
                for (i, byte) in payload.iter_mut().enumerate() {
                    *byte ^= key[i % 4];
                }
            }
            match opcode {
                CLOSE => {
                    let (code, reason) = match payload.len() {
                        0 => (1005, String::new()),
                        1 => return Err(PROTOCOL),
                        _ => (u16::from_be_bytes([payload[0], payload[1]]), String::from_utf8_lossy(&payload[2..]).into_owned()),
                    };
                    return Ok(Some(Message::Close(code, reason)));
                }
                PING => return Ok(Some(Message::Ping(payload.to_vec()))),
                PONG => return Ok(Some(Message::Pong)),
                TEXT | BINARY => {
                    let compressed = rsv == 0x40;
                    if self.open.is_some() || (rsv != 0 && !(compressed && self.deflate)) {
                        return Err(PROTOCOL);
                    }
                    self.open = Some((opcode, compressed));
                }
                0 => {
                    if self.open.is_none() || rsv != 0 {
                        return Err(PROTOCOL);
                    }
                }
                _ => return Err(PROTOCOL),
            }
            self.fragments.extend_from_slice(&payload);
            if !fin {
                continue;
            }
            let Some((opcode, compressed)) = self.open.take() else { return Err(PROTOCOL) };
            let mut data = std::mem::take(&mut self.fragments);
            if compressed {
                data = inflate(&data, self.limit).ok_or(TOO_BIG)?;
            }
            if opcode == TEXT && std::str::from_utf8(&data).is_err() {
                return Err(PROTOCOL);
            }
            return Ok(Some(Message::Data(data)));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(decoder: &mut Decoder, bytes: &[u8]) -> Result<Option<Message>, Violation> {
        decoder.buffer.extend_from_slice(bytes);
        decoder.next_message()
    }

    #[test]
    fn the_accept_key_of_the_rfc() {
        assert_eq!(accept_key(b"dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
    }

    #[test]
    fn deflate_is_accepted_as_bun_accepts_it() {
        assert!(accepts_deflate("permessage-deflate"));
        assert!(accepts_deflate("permessage-deflate; client_max_window_bits"));
        assert!(!accepts_deflate("permessage-deflate; server_max_window_bits=10"));
        assert!(!accepts_deflate("x-webkit-deflate-frame"));
        assert!(!accepts_deflate(""));
    }

    #[test]
    fn a_compressed_frame_reads_back_whatever_its_size() {
        for size in [0, 1, 125, 126, 70_000, MAX_CLIENT_MESSAGE] {
            let payload: Vec<u8> = (0..size).map(|i| b'a' + (i * 7 % 26) as u8).collect();
            let mut decoder = Decoder::new(true, true, MAX_CLIENT_MESSAGE);
            let frame = encode(TEXT, &deflate(&payload).unwrap(), true, true);
            assert_eq!(read(&mut decoder, &frame), Ok(Some(Message::Data(payload))), "size {size}");
        }
    }

    #[test]
    fn a_message_arrives_byte_by_byte_and_in_fragments() {
        let mut decoder = Decoder::new(true, false, MAX_CLIENT_MESSAGE);
        let mut first = encode(TEXT, b"hel", false, true).to_vec();
        first[0] = TEXT; // not final
        let wire = [first, encode(PING, b"p", false, true).to_vec(), encode(0, b"lo", false, true).to_vec()].concat();
        let mut got = Vec::new();
        for byte in wire {
            if let Some(message) = read(&mut decoder, &[byte]).unwrap() {
                got.push(message);
            }
        }
        assert_eq!(got, [Message::Ping(b"p".to_vec()), Message::Data(b"hello".to_vec())]);
    }

    #[test]
    fn what_bun_drops_is_dropped() {
        let strict = || Decoder::new(true, false, 16);
        assert!(read(&mut strict(), &encode(TEXT, b"hi", false, false)).is_err(), "unmasked");
        assert!(read(&mut strict(), &encode(TEXT, &[b'x'; 17], false, true)).is_err(), "too big");
        assert!(read(&mut strict(), &encode(TEXT, b"hi", true, true)).is_err(), "deflate not negotiated");
        let huge = deflate(&[b'x'; 4096]).unwrap();
        assert!(read(&mut Decoder::new(true, true, 100), &encode(TEXT, &huge, true, true)).is_err(), "too big once inflated");
        assert!(read(&mut strict(), &encode(TEXT, &[0xff], false, true)).is_err(), "not UTF-8");
    }

    #[test]
    fn close_codes_travel() {
        let mut decoder = Decoder::new(true, false, 16);
        assert_eq!(read(&mut decoder, &close_frame(4003, "device revoked", true)), Ok(Some(Message::Close(4003, "device revoked".into()))));
        assert_eq!(read(&mut decoder, &close_frame(1005, "", true)), Ok(Some(Message::Close(1005, String::new()))));
    }
}
