//! `server/notices/own-sound.ts`: the person's own notice sound, one file each,
//! always in the shape the client converts it to. What is stored is playable by
//! every window, and its length is read from its size.

use base64::Engine;
use serde_json::Value;
use topics_server_core::rusqlite::{params, Connection, OptionalExtension};

use super::types::{NOTICE_SAMPLE_RATE, OWN_SOUND_MAX_S, OWN_SOUND_NAME_MAX, WAV_HEADER_BYTES};

#[derive(Debug, Clone, PartialEq)]
pub struct OwnSound {
    pub name: String,
    pub wav: Vec<u8>,
}

/// 16-bit mono PCM at the one rate, header of 44 bytes, at most five seconds.
fn is_own_sound_wav(b: &[u8]) -> bool {
    let max = WAV_HEADER_BYTES + (OWN_SOUND_MAX_S * NOTICE_SAMPLE_RATE) as usize * 2;
    if b.len() <= WAV_HEADER_BYTES || b.len() > max {
        return false;
    }
    let u16_at = |at: usize| u16::from_le_bytes([b[at], b[at + 1]]);
    let u32_at = |at: usize| u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]]);
    &b[0..4] == b"RIFF"
        && &b[8..16] == b"WAVEfmt "
        && u32_at(16) == 16
        && u16_at(20) == 1
        && u16_at(22) == 1
        && u32_at(24) == NOTICE_SAMPLE_RATE
        && u16_at(34) == 16
        && &b[36..40] == b"data"
        && u32_at(40) as usize == b.len() - WAV_HEADER_BYTES
}

pub fn parse_own_sound(body: &Value) -> Result<OwnSound, String> {
    let name = body["name"].as_str().unwrap_or("").trim();
    if name.is_empty() || name.encode_utf16().count() > OWN_SOUND_NAME_MAX {
        return Err(format!("name must be 1 to {OWN_SOUND_NAME_MAX} characters"));
    }
    let wav = body["wav"].as_str().and_then(|text| base64::engine::general_purpose::STANDARD.decode(text).ok()).filter(|b| is_own_sound_wav(b));
    match wav {
        Some(wav) => Ok(OwnSound { name: name.into(), wav }),
        None => Err(format!("wav must be a base64 16-bit mono WAV at {NOTICE_SAMPLE_RATE} Hz, {OWN_SOUND_MAX_S} seconds at most")),
    }
}

/// None when there is none, or the table cannot be read: the generated sounds stay.
pub fn read_own_sound_name(db: &Connection, person_id: &str) -> Option<String> {
    let read = db.query_row("SELECT name FROM notice_own_sounds WHERE person_id = ?", [person_id], |r| r.get(0)).optional();
    read.unwrap_or_else(|why| {
        eprintln!("[notices] own sound unreadable: {why}");
        None
    })
}

pub fn read_own_sound_wav(db: &Connection, person_id: &str) -> topics_server_core::rusqlite::Result<Option<Vec<u8>>> {
    db.query_row("SELECT wav FROM notice_own_sounds WHERE person_id = ?", [person_id], |r| r.get(0)).optional()
}

pub fn write_own_sound(db: &Connection, person_id: &str, sound: &OwnSound, now_iso: &str) -> topics_server_core::rusqlite::Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO notice_own_sounds (person_id, name, wav, updated_at) VALUES (?,?,?,?)",
        params![person_id, sound.name, sound.wav, now_iso],
    )?;
    Ok(())
}
