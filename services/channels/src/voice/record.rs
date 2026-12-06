//! La registrazione di una chiamata: le due voci mescolate in un WAV mono a 16 kHz, scritto mentre si parla (30 minuti
//! tenuti in memoria sarebbero più di 100 MB). A chiamata finita diventa un m4a, che su WhatsApp si ascolta al volo.
//! Restano in `voce/registrazioni/` per 30 giorni: sono voci di persone vere, non si accumulano.

use std::collections::VecDeque;
use std::fs::File;
use std::io::{self, BufWriter, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// Quanta voce dell'altro si tiene in attesa dei fotogrammi di Jarvis con cui mescolarla (3 s di campioni): i due
/// flussi hanno ritmi propri, e oltre si butta il più vecchio invece di crescere. Si conta in campioni, non in
/// fotogrammi: il telefono dell'altro li manda della lunghezza che vuole.
const PEER_MAX: usize = 3 * 16_000;
pub const KEEP: Duration = Duration::from_secs(30 * 24 * 3600);

pub struct Recorder {
    out: BufWriter<File>,
    path: PathBuf,
    peer: VecDeque<i16>,
    samples: u32,
}

impl Recorder {
    pub fn create(path: &Path) -> io::Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let mut out = BufWriter::new(File::create(path)?);
        out.write_all(&header(0))?;
        Ok(Self { out, path: path.to_path_buf(), peer: VecDeque::new(), samples: 0 })
    }

    /// Voce dell'altro, di qualsiasi lunghezza.
    pub fn heard(&mut self, f: &[i16]) {
        self.peer.extend(f);
        let over = self.peer.len().saturating_sub(PEER_MAX);
        self.peer.drain(..over);
    }

    /// Il fotogramma che Jarvis ha appena mandato (voce o silenzio): si scrive mescolato a quello dell'altro.
    pub fn said(&mut self, f: &[i16]) -> io::Result<()> {
        let mut buf = Vec::with_capacity(f.len() * 2);
        for &s in f {
            let s = s as i32 + self.peer.pop_front().unwrap_or(0) as i32;
            buf.extend((s.clamp(i16::MIN as i32, i16::MAX as i32) as i16).to_le_bytes());
        }
        self.samples += f.len() as u32;
        self.out.write_all(&buf)
    }

    /// Chiude il file con le lunghezze vere nell'intestazione.
    pub fn finish(mut self) -> io::Result<PathBuf> {
        self.out.flush()?;
        let mut f = self.out.into_inner().map_err(|e| e.into_error())?;
        f.seek(SeekFrom::Start(0))?;
        f.write_all(&header(self.samples))?;
        Ok(self.path)
    }
}

fn header(samples: u32) -> Vec<u8> {
    let data = samples * 2;
    let mut h = Vec::with_capacity(44);
    h.extend(b"RIFF");
    h.extend((36 + data).to_le_bytes());
    h.extend(b"WAVEfmt ");
    h.extend(16u32.to_le_bytes());
    h.extend(1u16.to_le_bytes()); // PCM
    h.extend(1u16.to_le_bytes()); // mono
    h.extend(16000u32.to_le_bytes());
    h.extend(32000u32.to_le_bytes());
    h.extend(2u16.to_le_bytes());
    h.extend(16u16.to_le_bytes());
    h.extend(b"data");
    h.extend(data.to_le_bytes());
    h
}

/// Il WAV diventa un m4a (AAC, ~6 KB/s contro 32) con `afconvert` di macOS; il WAV si toglie. Se la conversione non
/// riesce resta il WAV, che si ascolta lo stesso.
pub async fn compress(wav: PathBuf) -> PathBuf {
    let m4a = wav.with_extension("m4a");
    let ok = tokio::process::Command::new("/usr/bin/afconvert")
        .args(["-f", "m4af", "-d", "aac", "-b", "32000"])
        .arg(&wav)
        .arg(&m4a)
        .status()
        .await
        .is_ok_and(|s| s.success());
    if ok && m4a.metadata().is_ok_and(|m| m.len() > 0) {
        let _ = std::fs::remove_file(&wav);
        m4a
    } else {
        let _ = std::fs::remove_file(&m4a);
        wav
    }
}

/// Toglie le registrazioni più vecchie di `keep`.
pub fn sweep(dir: &Path, keep: Duration) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let now = SystemTime::now();
    for e in entries.flatten() {
        let old = e.metadata().and_then(|m| m.modified()).is_ok_and(|t| now.duration_since(t).is_ok_and(|age| age > keep));
        if old {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_two_voices_end_up_mixed_in_a_wav_with_the_right_length() {
        let dir = std::env::temp_dir().join(format!("jc-rec-{}", std::process::id()));
        let path = dir.join("c.wav");
        let mut r = Recorder::create(&path).unwrap();
        // l'altro manda pezzi da 40 ms: nel fotogramma da 60 di Jarvis c'è tutto il primo e metà del secondo
        r.heard(&[1000; 640]);
        r.heard(&[1000; 640]);
        r.said(&[500; 960]).unwrap();
        // poi l'altro tace: i suoi 320 campioni rimasti, poi Jarvis da solo
        r.said(&[-200; 960]).unwrap();
        let b = std::fs::read(r.finish().unwrap()).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        let s = |k: usize| i16::from_le_bytes([b[44 + 2 * k], b[45 + 2 * k]]);
        assert_eq!(b.len(), 44 + 2 * 1920);
        assert_eq!(u32::from_le_bytes(b[40..44].try_into().unwrap()), 2 * 1920);
        assert!((0..960).all(|k| s(k) == 1500), "nessun buco nella voce dell'altro");
        assert!((960..1280).all(|k| s(k) == 800));
        assert!((1280..1920).all(|k| s(k) == -200));
    }

    #[test]
    fn a_loud_overlap_saturates_instead_of_wrapping() {
        let dir = std::env::temp_dir().join(format!("jc-rec2-{}", std::process::id()));
        let mut r = Recorder::create(&dir.join("c.wav")).unwrap();
        r.heard(&[30000; 2]);
        r.said(&[30000; 2]).unwrap();
        let b = std::fs::read(r.finish().unwrap()).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(i16::from_le_bytes([b[44], b[45]]), i16::MAX);
    }
}
