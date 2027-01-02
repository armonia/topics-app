//! `lib/replica-health.ts`: the health of a Litestream file replica, judged
//! from the files it leaves on disk and from its service log. Pure.

use serde::{Deserialize, Serialize};

use super::util::js_round;

pub const FRAME_MAGIC: [u8; 4] = [0x04, 0x22, 0x4d, 0x18];
pub const LEGACY_FRAME_MAGIC: [u8; 4] = [0x02, 0x21, 0x4c, 0x18];
pub const ENCRYPTED_HEAD: &str = "age-encryption.org";
pub const DEFAULT_MAX_WAL_LAG_MS: f64 = 60_000.0;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplicaFile {
    pub path: String,
    pub bytes: u64,
    pub modified_ms: f64,
    pub head: Vec<u8>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Generation {
    pub id: String,
    pub wal: Vec<ReplicaFile>,
    pub snapshots: Vec<ReplicaFile>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reading {
    pub generations: Vec<Generation>,
    pub database_modified_ms: Option<f64>,
    pub service_error_lines: Vec<String>,
    pub now_ms: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StoredFormat {
    // Declared in the alphabetical order `formats` is sorted in.
    Compressed,
    Empty,
    Encrypted,
    Foreign,
}

impl StoredFormat {
    fn name(self) -> &'static str {
        match self {
            Self::Compressed => "compressed",
            Self::Empty => "empty",
            Self::Encrypted => "encrypted",
            Self::Foreign => "foreign",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Diagnosis {
    pub failure: &'static str,
    pub cause: &'static str,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Verdict {
    pub healthy: bool,
    pub generation: Option<String>,
    pub wal_age_ms: Option<f64>,
    pub snapshot_age_ms: Option<f64>,
    pub formats: Vec<StoredFormat>,
    pub diagnosis: Option<Diagnosis>,
    pub reasons: Vec<String>,
}

const SIGNATURES: [(&str, &str, &str); 3] = [
    ("bad magic number", "not-decrypting", "the generation in progress holds encrypted segments and the service is not decrypting them: the encryption block is missing from the config it actually loads, or it loads a different config than the one that opened that generation"),
    ("no identity matched any of the recipients", "wrong-key", "the service decrypts with a key the generation in progress was not written to: the identity was rotated or regenerated while that generation was open"),
    ("EOF", "damaged-segment", "a segment of the generation in progress is empty or cut short, so the position cannot be read past it"),
];

pub fn classify_position_error(line: &str) -> Option<Diagnosis> {
    if !line.contains("cannot determine replica position") {
        return None;
    }
    Some(SIGNATURES.iter().find(|s| line.contains(s.0)).map_or(
        Diagnosis { failure: "unknown", cause: "the position of the replica cannot be read, for a reason this message does not cover" },
        |s| Diagnosis { failure: s.1, cause: s.2 },
    ))
}

pub fn stored_format(file: &ReplicaFile) -> StoredFormat {
    if file.bytes == 0 {
        StoredFormat::Empty
    } else if file.head.starts_with(&FRAME_MAGIC) || file.head.starts_with(&LEGACY_FRAME_MAGIC) {
        StoredFormat::Compressed
    } else if file.head.starts_with(ENCRYPTED_HEAD.as_bytes()) {
        StoredFormat::Encrypted
    } else {
        StoredFormat::Foreign
    }
}

fn newest<'a>(files: impl Iterator<Item = &'a ReplicaFile>) -> Option<&'a ReplicaFile> {
    files.fold(None, |best: Option<&ReplicaFile>, f| match best {
        Some(b) if f.modified_ms <= b.modified_ms => Some(b),
        _ => Some(f),
    })
}

/// The generation holding the newest file of all.
pub fn generation_in_use(generations: &[Generation]) -> Option<&Generation> {
    let mut best: Option<(&Generation, f64)> = None;
    for g in generations {
        let Some(latest) = newest(g.wal.iter().chain(&g.snapshots)) else { continue };
        if best.is_none_or(|b| latest.modified_ms > b.1) {
            best = Some((g, latest.modified_ms));
        }
    }
    best.map(|b| b.0)
}

pub fn judge(reading: &Reading, max_wal_lag_ms: f64) -> Verdict {
    let diagnosis = reading.service_error_lines.iter().find_map(|l| classify_position_error(l));
    let Some(generation) = generation_in_use(&reading.generations) else {
        return Verdict { healthy: false, generation: None, wal_age_ms: None, snapshot_age_ms: None, formats: Vec::new(), diagnosis, reasons: vec!["the replica holds no generation: nothing has ever been copied".into()] };
    };
    let mut reasons = Vec::new();
    let mut formats: Vec<StoredFormat> = generation.wal.iter().chain(&generation.snapshots).map(stored_format).collect();
    formats.sort();
    formats.dedup();
    let broken: Vec<&str> = generation.wal.iter().filter(|f| matches!(stored_format(f), StoredFormat::Empty | StoredFormat::Foreign)).map(|f| f.path.as_str()).collect();
    if !broken.is_empty() {
        reasons.push(format!("{} file(s) in the generation in progress are empty or of no known format, which stops the copy at the next restart of the service: {}", broken.len(), broken.join(", ")));
    }
    if formats.len() > 1 {
        let names: Vec<&str> = formats.iter().map(|f| f.name()).collect();
        reasons.push(format!("the generation in progress mixes {} files: something wrote into it with other settings than the ones that opened it, and whatever cannot be read back stops the copy", names.join(" and ")));
    }
    let wal = newest(generation.wal.iter());
    let snapshot = newest(generation.snapshots.iter());
    match (wal, reading.database_modified_ms) {
        (None, _) => reasons.push("the generation in progress holds no WAL segment: only snapshots, so a restore loses everything written since the last one".into()),
        (Some(wal), Some(db)) if db - wal.modified_ms > max_wal_lag_ms => {
            let lag = js_round((db - wal.modified_ms) / 1000.0);
            reasons.push(format!("the database changed {lag}s after the newest segment: the copy every few seconds is dead and only the snapshots are left"));
        }
        _ => {}
    }
    if let Some(d) = &diagnosis {
        reasons.push(format!("the service log says the position cannot be read: {}", d.cause));
    } else if !reading.service_error_lines.is_empty() {
        reasons.push(format!("{} error line(s) in the service log inside the window looked at", reading.service_error_lines.len()));
    }
    Verdict {
        healthy: reasons.is_empty(),
        generation: Some(generation.id.clone()),
        wal_age_ms: wal.map(|f| reading.now_ms - f.modified_ms),
        snapshot_age_ms: snapshot.map(|f| reading.now_ms - f.modified_ms),
        formats,
        diagnosis,
        reasons,
    }
}
