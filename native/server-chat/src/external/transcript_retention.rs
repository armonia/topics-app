//! `scripts/lib/retention/transcript-retention.ts`: which session transcripts are old
//! enough to be gzipped in place, and reading one that already was.

use std::path::Path;

use super::util::js_number;

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptFileStat {
    pub id: String,
    pub mtime_ms: f64,
    pub compressed: bool,
}

const DEFAULT_COMPRESS_DAYS: f64 = 7.0;
const DAY_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;

/// `TOPICS_TRANSCRIPT_COMPRESS_DAYS`, 7 when absent or not a positive number.
pub fn transcript_compress_days(value: Option<&str>) -> f64 {
    let raw = value.map_or(f64::NAN, js_number);
    if raw.is_finite() && raw > 0.0 {
        raw
    } else {
        DEFAULT_COMPRESS_DAYS
    }
}

pub fn files_to_compress(files: &[TranscriptFileStat], now: f64, compress_days: f64) -> Vec<String> {
    let cutoff = now - compress_days * DAY_MS;
    files.iter().filter(|f| !f.compressed && f.mtime_ms < cutoff).map(|f| f.id.clone()).collect()
}

/// The plain file first, then `<path>.gz` through `gunzip`.
pub fn read_transcript_jsonl(path: &Path, gunzip: &dyn Fn(&[u8]) -> Result<Vec<u8>, String>) -> Result<Option<String>, String> {
    let text = |bytes: Vec<u8>| String::from_utf8_lossy(&bytes).into_owned();
    if path.exists() {
        return std::fs::read(path).map(|b| Some(text(b))).map_err(|e| e.to_string());
    }
    let mut packed = path.as_os_str().to_owned();
    packed.push(".gz");
    let packed = Path::new(&packed);
    if packed.exists() {
        let bytes = std::fs::read(packed).map_err(|e| e.to_string())?;
        return gunzip(&bytes).map(|b| Some(text(b)));
    }
    Ok(None)
}
