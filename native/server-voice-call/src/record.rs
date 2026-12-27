//! The recording of a call (`audio/record.ts`): the two voices mixed into a
//! 16 kHz mono WAV, written while people talk, turned into an m4a where the
//! platform can, and removed after 30 days.

use crate::natural::wav_header;
use std::collections::VecDeque;
use std::fs::{self, File};
use std::io::{self, Seek, SeekFrom, Write};
use std::path::Path;

/// How much of the other side's voice waits to be mixed (3 s); past this the oldest is dropped.
const PEER_MAX: usize = 3 * 16_000;
pub const KEEP_MS: f64 = (30u64 * 24 * 3600 * 1000) as f64;
pub const CONVERTER_PATH: &str = "/usr/bin/afconvert";

pub struct Recorder {
    path: String,
    file: Box<dyn RecordFile>,
    peer: VecDeque<i16>,
    samples: usize,
    /// Why the recording stopped, or `None` while it is fine.
    pub failed: Option<String>,
}

/// What the recorder needs of a file: tests stand in a failing disk.
pub trait RecordFile: Write + Seek + Send {}
impl<T: Write + Seek + Send> RecordFile for T {}

impl Recorder {
    pub fn create(path: &str) -> io::Result<Self> {
        if let Some(dir) = Path::new(path).parent().filter(|d| !d.as_os_str().is_empty()) {
            fs::create_dir_all(dir)?;
        }
        Self::with_file(path, Box::new(File::create(path)?))
    }

    pub fn with_file(path: &str, mut file: Box<dyn RecordFile>) -> io::Result<Self> {
        file.write_all(&wav_header(0))?;
        Ok(Self { path: path.to_string(), file, peer: VecDeque::new(), samples: 0, failed: None })
    }

    /// The other side's voice, any length.
    pub fn heard(&mut self, f: &[i16]) {
        self.peer.extend(f);
        let over = self.peer.len().saturating_sub(PEER_MAX);
        self.peer.drain(..over);
    }

    /// The frame the assistant just sent, written mixed with the other side's.
    pub fn said(&mut self, f: &[i16]) {
        let mut audio = Vec::with_capacity(f.len() * 2);
        for s in f {
            audio.extend(s.saturating_add(self.peer.pop_front().unwrap_or(0)).to_le_bytes());
        }
        if self.failed.is_some() {
            return;
        }
        match self.file.write_all(&audio) {
            Ok(()) => self.samples += f.len(),
            // a full disk mid-call: the call goes on unrecorded
            Err(e) => self.failed = Some(e.to_string()),
        }
    }

    /// Closes the file with the real lengths in the header.
    pub fn finish(mut self) -> io::Result<String> {
        self.file.seek(SeekFrom::Start(0))?;
        self.file.write_all(&wav_header(self.samples))?;
        self.file.flush()?;
        Ok(self.path)
    }
}

/// The WAV becomes an m4a with `afconvert` (`run` says whether it succeeded);
/// where that is not available or fails, the WAV stays.
pub fn compress(wav: &str, run: impl FnOnce(&[String]) -> bool, has_converter: bool) -> String {
    if !has_converter {
        return wav.to_string();
    }
    let cut = wav.len().saturating_sub(4);
    let stem = match wav.get(cut..) {
        Some(ext) if ext.eq_ignore_ascii_case(".wav") => &wav[..cut],
        _ => wav,
    };
    let m4a = format!("{stem}.m4a");
    let argv: Vec<String> = [CONVERTER_PATH, "-f", "m4af", "-d", "aac", "-b", "32000", wav, &m4a].map(str::to_string).to_vec();
    let ok = run(&argv);
    let size = fs::metadata(&m4a).map_or(0, |m| m.len());
    if ok && size > 0 {
        let _ = fs::remove_file(wav);
        return m4a;
    }
    let _ = fs::remove_file(&m4a);
    wav.to_string()
}

/// Removes the recordings older than `keep_ms`.
pub fn sweep(dir: &Path, keep_ms: f64, now_ms: f64) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(modified) = fs::metadata(&path).and_then(|m| m.modified()) else { continue };
        let at = match modified.duration_since(std::time::UNIX_EPOCH) {
            Ok(d) => d.as_secs_f64() * 1000.0,
            Err(e) => -e.duration().as_secs_f64() * 1000.0,
        };
        if now_ms - at > keep_ms {
            let _ = fs::remove_file(&path);
        }
    }
}
