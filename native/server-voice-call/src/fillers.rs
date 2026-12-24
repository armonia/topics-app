//! The fillers in the voice of the calls (`fillers.ts`): one PCM file per line
//! in `<voice home>/fillers/<voice>/`, the missing ones made for the next calls.

use crate::pcm::{i16_from_le, i16_to_le, Resampler};
use crate::rules::ACK_FROM;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

pub const FILLER_LINES: [&str; 7] =
    ["Un attimo…", "Allora…", "Vediamo…", "Dunque…", "Ok, dammi un attimo.", "Fammi vedere un secondo.", "Mmh, ci penso un attimo."];

pub fn filler_dir(voice_home: &Path, voice: &str) -> PathBuf {
    let dir = voice_home.join("fillers");
    // joining nothing would leave a trailing separator
    if voice.is_empty() { dir } else { dir.join(voice) }
}

/// The fillers already on disk, in line order.
pub fn load_fillers(dir: &Path) -> Vec<Vec<i16>> {
    (0..FILLER_LINES.len()).filter_map(|i| fs::read(dir.join(format!("{i}.pcm"))).ok().map(|b| i16_from_le(&b))).collect()
}

/// One `make_fillers` at a time per process: the host keeps one of these.
#[derive(Default)]
pub struct FillerGuard(AtomicBool);

impl FillerGuard {
    /// True when the caller may start making; it then calls `done`.
    pub fn begin(&self) -> bool {
        !self.0.swap(true, Ordering::SeqCst)
    }
    pub fn done(&self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// Makes the missing lines. `say` returns the 24 kHz audio of one line.
pub fn make_fillers(dir: &Path, mut say: impl FnMut(&str) -> Option<Vec<i16>>, mut note: impl FnMut(&str)) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    for (i, line) in FILLER_LINES.iter().enumerate() {
        let path = dir.join(format!("{i}.pcm"));
        if path.exists() {
            continue;
        }
        let Some(a) = say(line) else {
            note(&format!("voce: intercalare «{line}» non generato"));
            continue;
        };
        let pcm = trim_silence(&Resampler::new().push(&a));
        let max_ms = if i >= ACK_FROM { 2600 } else { 1500 };
        if pcm.len() > 16 * max_ms || pcm.len() < 16000 / 5 {
            note(&format!("voce: intercalare «{line}» scartato ({} ms)", pcm.len() / 16));
            continue;
        }
        fs::write(path, i16_to_le(&pcm))?;
    }
    Ok(())
}

pub fn trim_silence(pcm: &[i16]) -> Vec<i16> {
    let loud = |s: &i16| s.unsigned_abs() > 400;
    let end = pcm.iter().rposition(loud).map_or(0, |last| (last + 1600).min(pcm.len()));
    let cut = &pcm[..end];
    let start = cut.iter().position(loud).map_or(0, |first| first.saturating_sub(480));
    cut[start..].to_vec()
}
