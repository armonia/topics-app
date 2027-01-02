//! `scripts/mail-adapters/lib/imap-adapter.ts`: read only, headers only. The cursor is
//! `<UIDVALIDITY>:<last UID handed out>`.

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig};
use base64::engine::DecodePaddingMode;
use base64::Engine;

use super::address::{addresses_of, sender_address_of};
use super::contract::{AdapterError, ContractMessage, ListAdapter, ListRequest, ListResponse};
use super::js::{self, iso_time, trim};
use crate::ports::inbox::{BoxFuture, ImapRawMessage, ImapSession, PecVerify};

/// The header fields asked for: never the body.
pub const IMAP_HEADER_FIELDS: [&str; 9] = ["From", "To", "Subject", "Message-ID", "In-Reply-To", "Date", "Authentication-Results", "X-Trasporto", "X-Ricevuta"];

/// Unfolds a raw header block into name -> first value, names lowercased, in order.
pub fn parse_header_block(raw: &str) -> Vec<(String, String)> {
    let mut unfolded = String::with_capacity(raw.len());
    let mut chars = raw.replace("\r\n", "\n").chars().collect::<Vec<_>>().into_iter().peekable();
    while let Some(c) = chars.next() {
        if c == '\n' && matches!(chars.peek(), Some(' ' | '\t')) {
            while matches!(chars.peek(), Some(' ' | '\t')) {
                chars.next();
            }
            unfolded.push(' ');
        } else {
            unfolded.push(c);
        }
    }
    let mut out: Vec<(String, String)> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for line in unfolded.split('\n') {
        let Some(colon) = line.find(':').filter(|c| *c > 0) else { continue };
        let name = trim(&line[..colon]).to_lowercase();
        if seen.insert(name.clone()) {
            out.push((name, trim(&line[colon + 1..]).to_string()));
        }
    }
    out
}

/// `atob`: forgiving base64.
fn atob(data: &str) -> Option<Vec<u8>> {
    let mut data = data;
    if data.len() % 4 == 0 {
        data = data.strip_suffix("==").or_else(|| data.strip_suffix('=')).unwrap_or(data);
    }
    if data.len() % 4 == 1 {
        return None;
    }
    let engine = GeneralPurpose::new(&base64::alphabet::STANDARD, GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true).with_decode_padding_mode(DecodePaddingMode::RequireNone));
    engine.decode(data).ok()
}

fn decode_q(text: &str) -> Vec<u8> {
    let units: Vec<u16> = text.encode_utf16().collect();
    let hex = |u: u16| char::from_u32(u32::from(u)).and_then(|c| c.to_digit(16));
    let mut bytes = Vec::with_capacity(units.len());
    let mut i = 0;
    while i < units.len() {
        let unit = units[i];
        if unit == u16::from(b'_') {
            bytes.push(0x20);
        } else if let (true, Some(high), Some(low)) = (unit == u16::from(b'='), units.get(i + 1).copied().and_then(hex), units.get(i + 2).copied().and_then(hex)) {
            bytes.push((high * 16 + low) as u8);
            i += 2;
        } else {
            bytes.push((unit & 0xff) as u8);
        }
        i += 1;
    }
    bytes
}

/// One `=?charset?b|q?data?=` at the start of `text`: `(length, charset, kind, data)`.
fn word_at(text: &str) -> Option<(usize, &str, char, &str)> {
    let is_space = |c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}';
    let rest = text.strip_prefix("=?")?;
    let charset_end = rest.find(|c| c == '?' || is_space(c))?;
    let (charset, after) = rest.split_at(charset_end);
    if charset.is_empty() {
        return None;
    }
    let mut kind_chars = after.strip_prefix('?')?.chars();
    let kind = kind_chars.next().filter(|k| matches!(k.to_ascii_lowercase(), 'b' | 'q'))?;
    let data_on = kind_chars.as_str().strip_prefix('?')?;
    let data_end = data_on.find(|c| c == '?' || is_space(c)).unwrap_or(data_on.len());
    let (data, tail) = data_on.split_at(data_end);
    let tail = tail.strip_prefix("?=")?;
    Some((text.len() - tail.len(), charset, kind, data))
}

fn decode_word_strict(charset: &str, kind: char, data: &str) -> Option<String> {
    let bytes = if kind.to_ascii_lowercase() == 'b' { atob(data)? } else { decode_q(data) };
    let label = charset.split('*').next().unwrap_or("").to_lowercase();
    let encoding = encoding_rs::Encoding::for_label(label.as_bytes()).filter(|e| *e != encoding_rs::REPLACEMENT)?;
    let without_bom = match encoding_rs::Encoding::for_bom(&bytes) {
        Some((found, length)) if found == encoding => &bytes[length..],
        _ => &bytes[..],
    };
    encoding.decode_without_bom_handling_and_without_replacement(without_bom).map(|s| s.into_owned())
}

/// RFC 2047 encoded words to text; a word it cannot decode stays as written.
pub fn decode_words(value: &str) -> String {
    let is_space = |c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}';
    // Whitespace between two adjacent encoded words is not part of the text.
    let mut joined = String::with_capacity(value.len());
    let mut rest = value;
    while !rest.is_empty() {
        if let Some((length, ..)) = word_at(rest) {
            joined.push_str(&rest[..length]);
            rest = &rest[length..];
            let after = rest.trim_start_matches(is_space);
            if after.len() < rest.len() && after.starts_with("=?") {
                rest = after;
            }
            continue;
        }
        let step = rest.chars().next().map_or(1, char::len_utf8);
        joined.push_str(&rest[..step]);
        rest = &rest[step..];
    }
    let mut out = String::with_capacity(joined.len());
    let mut rest = joined.as_str();
    while !rest.is_empty() {
        if let Some((length, charset, kind, data)) = word_at(rest) {
            match decode_word_strict(charset, kind, data) {
                Some(text) => out.push_str(&text),
                None => out.push_str(&rest[..length]),
            }
            rest = &rest[length..];
            continue;
        }
        let step = rest.chars().next().map_or(1, char::len_utf8);
        out.push_str(&rest[..step]);
        rest = &rest[step..];
    }
    out
}

/// `per conto di:?\s*([^\s"<>]+@[^\s"<>]+)`, ignoring case.
fn pec_sender(from: &str) -> Option<String> {
    let re = regex::Regex::new(r#"(?i-u:per conto di):?[\s\x{feff}]*([^\s\x{feff}"<>]+@[^\s\x{feff}"<>]+)"#).ok()?;
    let found = re.captures(from)?.get(1)?.as_str().to_lowercase();
    Some(found.trim_end_matches(['>', '"']).to_string())
}

#[derive(Clone, Default)]
pub struct ImapListOptions {
    /// Set for a PEC mailbox: the authserv-id written on a certified message.
    pub pec_authserv: Option<String>,
    pub pec_verify: Option<Arc<dyn PecVerify>>,
}

fn to_contract(raw: &ImapRawMessage, uid_validity: &str, options: &ImapListOptions) -> Result<ContractMessage, AdapterError> {
    let headers: HashMap<String, String> = parse_header_block(&raw.headers).into_iter().collect();
    let get = |name: &str| headers.get(&name.to_lowercase()).cloned().unwrap_or_default();
    let Some(internal) = raw.internal_date else { return Err(AdapterError(format!("IMAP message {} has no INTERNALDATE", raw.uid))) };
    let from_header = decode_words(&get("From"));
    let pec = options.pec_authserv.as_deref().filter(|a| !a.is_empty());
    let certified = pec.is_some() && get("X-Trasporto").to_lowercase() == "posta-certificata";
    let pec_from = pec.and_then(|_| pec_sender(&from_header)).unwrap_or_default();
    let from = Some(pec_from.clone())
        .filter(|s| !s.is_empty())
        .or_else(|| Some(sender_address_of(&from_header)).filter(|s| !s.is_empty()))
        .unwrap_or_else(|| trim(&from_header).to_string());
    let message_id = Some(get("Message-ID")).filter(|s| !s.is_empty());
    let domain = if from.contains('@') { from.rsplit('@').next().unwrap_or("").to_string() } else { String::new() };
    let auth_results = match pec {
        // In a PEC mailbox no other line counts.
        Some(authserv) => (certified && !pec_from.is_empty() && !domain.is_empty()).then(|| format!("{authserv}; pec=pass header.from={domain}")),
        None => Some(get("Authentication-Results")).filter(|s| !s.is_empty()),
    };
    Ok(ContractMessage {
        id: message_id.clone().unwrap_or_else(|| format!("uid:{uid_validity}:{}", raw.uid)),
        thread_id: None,
        message_id,
        in_reply_to: Some(get("In-Reply-To")).filter(|s| !s.is_empty()),
        to: addresses_of(&decode_words(&get("To"))),
        subject: decode_words(&get("Subject")),
        snippet: String::new(),
        auth_results,
        sent_at: Some(get("Date")).filter(|d| !d.is_empty()).and_then(|d| js::date_parse(&d)).map(iso_time),
        received_at: iso_time(internal),
        from,
    })
}

fn cursor_of(value: Option<&str>) -> Option<(&str, u64)> {
    let (validity, uid) = value?.split_once(':')?;
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    (digits(validity) && digits(uid)).then(|| Some((validity, uid.parse().ok()?))).flatten()
}

pub struct ImapList {
    pub session: Arc<dyn ImapSession>,
    pub options: ImapListOptions,
}

impl ImapList {
    async fn run(&self, request: ListRequest) -> Result<ListResponse, AdapterError> {
        let (uid_validity, uid_next) = self.session.open().await.map_err(AdapterError)?;
        let asked = request.cursor.as_deref();
        let cursor = cursor_of(asked);
        if asked.is_some_and(|c| !c.is_empty()) && cursor.is_none_or(|(v, _)| v != uid_validity) {
            return Ok(ListResponse { messages: Vec::new(), cursor: None, more: false, expired: true });
        }
        // `UID n:*` answers the highest UID even when it is below n.
        let found: Vec<u64> = match cursor {
            Some((_, after)) => self.session.search_from(after.saturating_add(1)).await.map_err(AdapterError)?.into_iter().filter(|u| *u > after).collect(),
            None => self.session.search_since(request.since_ms - 86_400_000).await.map_err(AdapterError)?,
        };
        let uids: Vec<u64> = found.into_iter().collect::<BTreeSet<_>>().into_iter().collect();
        let size = request.limit.max(1);
        let chunk: Vec<u64> = uids.iter().take(size).copied().collect();
        let more = uids.len() > chunk.len();
        let mut fetched = if chunk.is_empty() { Vec::new() } else { self.session.fetch(&chunk).await.map_err(AdapterError)? };
        if fetched.len() != chunk.len() {
            return Err(AdapterError(format!("asked {} IMAP messages, got {}", chunk.len(), fetched.len())));
        }
        fetched.sort_by_key(|m| m.uid);
        let mut converted = Vec::with_capacity(fetched.len());
        for raw in &fetched {
            let mut message = to_contract(raw, &uid_validity, &self.options)?;
            if let (true, Some(verify)) = (message.auth_results.is_some(), &self.options.pec_verify) {
                let Some(envelope) = self.session.fetch_raw(raw.uid).await.map_err(AdapterError)? else {
                    return Err(AdapterError("the IMAP session cannot fetch a whole envelope to verify it".into()));
                };
                if !verify.verify(&envelope, &message.from).await.unwrap_or(false) {
                    message.auth_results = None;
                }
            }
            converted.push(message);
        }
        // SINCE is a day: the first read keeps only the window asked for.
        converted.retain(|m| cursor.is_some() || js::date_parse(&m.received_at).is_some_and(|t| t > request.since_ms));
        // Nothing in the window with no cursor: the next read starts at UIDNEXT.
        let next = match chunk.last() {
            Some(last) => format!("{uid_validity}:{last}"),
            None => request.cursor.clone().unwrap_or_else(|| format!("{uid_validity}:{}", uid_next.saturating_sub(1))),
        };
        Ok(ListResponse { messages: converted, cursor: Some(next), more, expired: false })
    }
}

impl ListAdapter for ImapList {
    fn list(&self, request: ListRequest) -> BoxFuture<'_, Result<ListResponse, AdapterError>> {
        Box::pin(self.run(request))
    }
}
