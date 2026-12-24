//! `server/services/fseventsd-alarm.ts`: while the last row of the recorder's
//! log is a fresh alarm, the agent seats are halved and the person told once.

use std::io::{Read, Seek, SeekFrom};

use serde_json::Value;

pub const FSEVENTSD_ALARM_FRESH_MS: f64 = 15.0 * 60_000.0;
const TAIL_BYTES: u64 = 8192;
/// Shown to the person once per episode.
const NOTICE: &str = "fseventsd trattiene memoria: posti agenti dimezzati, serve riavviare fseventsd (con i permessi di amministratore)";

fn last_row(path: &str) -> Option<Value> {
    let mut file = std::fs::File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    let len = size.min(TAIL_BYTES);
    file.seek(SeekFrom::Start(size - len)).ok()?;
    let mut chunk = Vec::new();
    file.take(len).read_to_end(&mut chunk).ok()?;
    let text = String::from_utf8_lossy(&chunk);
    let last = text.split('\n').rfind(|l| !super::js::trim(l).is_empty())?;
    serde_json::from_str(last).ok()
}

pub fn fseventsd_alarm_active(path: Option<&str>, now_ms: f64) -> bool {
    let Some(path) = path.filter(|p| !p.is_empty()) else { return false };
    let Some(row) = last_row(path) else { return false };
    let Some(ts) = row.get("ts").and_then(Value::as_f64) else { return false };
    if now_ms - ts * 1000.0 > FSEVENTSD_ALARM_FRESH_MS {
        return false;
    }
    row.get("allarme").and_then(Value::as_str).is_some_and(|a| !a.is_empty())
}

pub fn reduce_seats_for_alarm(recommended: f64, alarm: bool) -> f64 {
    if alarm {
        (recommended / 2.0).floor().max(1.0)
    } else {
        recommended
    }
}

#[derive(Default)]
pub struct FseventsdSeatBrake {
    announced: bool,
}

impl FseventsdSeatBrake {
    /// Reduces the seats under alarm and calls `notify` once per episode.
    pub fn apply(&mut self, recommended: f64, path: Option<&str>, now_ms: f64, notify: impl FnOnce(&str)) -> f64 {
        let alarm = fseventsd_alarm_active(path, now_ms);
        if alarm && !self.announced {
            self.announced = true;
            notify(NOTICE);
        } else if !alarm {
            self.announced = false;
        }
        reduce_seats_for_alarm(recommended, alarm)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn alarm_and_brake() {
        let path = std::env::temp_dir().join(format!("fsev-{}.log", std::process::id()));
        let p = path.to_str().unwrap();
        let now = 1_000_000_000.0;
        let write = |text: &str| std::fs::write(&path, text).unwrap();
        write("{\"ts\":999000}\n{\"ts\":999999,\"allarme\":\"x\"}\n\n");
        assert!(fseventsd_alarm_active(Some(p), now));
        assert!(!fseventsd_alarm_active(Some(p), now + 16.0 * 60_000.0));
        let mut brake = FseventsdSeatBrake::default();
        let mut told = 0;
        assert_eq!(brake.apply(5.0, Some(p), now, |_| told += 1), 2.0);
        assert_eq!(brake.apply(1.0, Some(p), now, |_| told += 1), 1.0);
        assert_eq!(told, 1);
        write("{\"ts\":999999}\n");
        assert_eq!(brake.apply(5.0, Some(p), now, |_| told += 1), 5.0);
        for bad in ["not json", "null", "{\"allarme\":\"x\"}", "{\"ts\":999999,\"allarme\":\"\"}", ""] {
            write(bad);
            assert!(!fseventsd_alarm_active(Some(p), now), "{bad}");
        }
        std::fs::remove_file(&path).unwrap();
        assert!(!fseventsd_alarm_active(Some(p), now));
        assert!(!fseventsd_alarm_active(None, now));
    }
}
