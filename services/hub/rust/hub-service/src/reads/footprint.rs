//! Real memory per process (phys_footprint) in MB. `ps` RSS misses compressed memory, so one `footprint` call reads all
//! the pids at once; a process it cannot read (root's) falls back to one `top`. Each pid is read again after two minutes at
//! most: reading dozens of pids every few seconds was most of a core.
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const TTL: Duration = Duration::from_secs(120);
/// At most this many pids go to the `top` fallback (one `top` call samples the whole system).
pub const TOP_MAX: usize = 32;
/// 04/12: footprint ran 6 times a minute on short-lived agent pids (16% of a core). Same gates as src/mac.mjs:
/// only pids with RSS >= MIN_RSS_MB alive for >= MIN_AGE_S, the MAX_PIDS biggest, one run per INTERVAL_S across all
/// processes (exclusive slot file shared with the Node readers).
pub const MIN_RSS_MB: u64 = 100;
pub const MIN_AGE_S: u64 = 30;
pub const MAX_PIDS: usize = 24;
pub const INTERVAL_S: u64 = 60;

/// Pids worth a footprint: known, big, old enough; biggest first. info: pid -> (rss KB, age s).
pub fn eligible(pids: &[u32], info: &HashMap<u32, (u64, u64)>) -> Vec<u32> {
    let mut v: Vec<(u32, u64)> = pids.iter().filter_map(|p| info.get(p).filter(|(rss, age)| *rss >= MIN_RSS_MB * 1024 && *age >= MIN_AGE_S).map(|(rss, _)| (*p, *rss))).collect();
    v.sort_by(|a, b| b.1.cmp(&a.1));
    v.into_iter().take(MAX_PIDS).map(|(p, _)| p).collect()
}

/// ps etime («4-19:32:05», «19:32:05», «32:05») in seconds.
pub fn etime_secs(e: &str) -> Option<u64> {
    let (days, rest) = match e.split_once('-') { Some((d, r)) => (d.parse::<u64>().ok()?, r), None => (0, e) };
    let parts: Vec<u64> = rest.split(':').map(|x| x.parse().ok()).collect::<Option<_>>()?;
    let s = match parts.as_slice() { [m, s] => m * 60 + s, [h, m, s] => h * 3600 + m * 60 + s, _ => return None };
    Some(days * 86400 + s)
}

/// One run per window: whoever creates the window's file first wins (create_new is atomic across processes).
pub fn claim_slot(dir: &std::path::Path, now_s: u64) -> bool {
    let slot = now_s / INTERVAL_S;
    let _ = std::fs::create_dir_all(dir);
    if std::fs::OpenOptions::new().write(true).create_new(true).open(dir.join(format!("footprint.slot-{}", slot * INTERVAL_S * 1000 / 60000))).is_err() {
        return false;
    }
    if let Ok(rd) = std::fs::read_dir(dir) {
        for f in rd.flatten() {
            let n = f.file_name().to_string_lossy().to_string();
            if let Some(k) = n.strip_prefix("footprint.slot-").and_then(|k| k.parse::<u64>().ok()) {
                if k + 2 < slot { let _ = std::fs::remove_file(f.path()); }
            }
        }
    }
    true
}

fn slot_dir() -> std::path::PathBuf {
    std::path::PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".cache/usage-hub")
}

#[derive(Default)]
pub struct Footprints {
    cache: Mutex<HashMap<u32, (Instant, f64)>>,
}

/// Lines like `name [pid]: 64-bit    Footprint: 350 MB (16384 bytes per page)`: MB per pid.
pub fn parse_footprint(out: &str) -> HashMap<u32, f64> {
    let mut map = HashMap::new();
    for line in out.lines() {
        let Some(open) = line.find('[') else { continue };
        let rest = &line[open + 1..];
        let Some(close) = rest.find("]: ") else { continue };
        let Ok(pid) = rest[..close].parse::<u32>() else { continue };
        let Some(at) = rest[close..].find("Footprint: ") else { continue };
        let mut it = rest[close + at + "Footprint: ".len()..].split_whitespace();
        let (Some(n), Some(unit)) = (it.next().and_then(|n| n.parse::<f64>().ok()), it.next()) else { continue };
        let k = match unit {
            "KB" => 1.0 / 1024.0,
            "MB" => 1.0,
            "GB" => 1024.0,
            _ => continue,
        };
        map.insert(pid, n * k);
    }
    map
}

/// `top -l 1 -pid N -stats pid,mem`: the line of `pid` is «pid  64M+».
pub fn parse_top_mem(out: &str, pid: u32) -> f64 {
    for line in out.lines() {
        let mut t = line.split_whitespace();
        if t.next().and_then(|p| p.parse::<u32>().ok()) != Some(pid) {
            continue;
        }
        let Some(m) = t.next() else { continue };
        let m = m.trim_end_matches(['+', '-']);
        let (num, unit) = match m.char_indices().find(|(_, c)| c.is_ascii_alphabetic()) {
            Some((i, _)) => (&m[..i], &m[i..]),
            None => (m, "B"),
        };
        let Ok(n) = num.parse::<f64>() else { continue };
        let k = match unit {
            "B" => 1.0 / 1_048_576.0,
            "K" => 1.0 / 1024.0,
            "M" => 1.0,
            "G" => 1024.0,
            "T" => 1_048_576.0,
            _ => continue,
        };
        return n * k;
    }
    0.0
}

impl Footprints {
    /// pid → MB, only for the pids that could be read.
    pub async fn map(&self, pids: &[u32]) -> HashMap<u32, f64> {
        let mut want: Vec<u32> = pids.to_vec();
        want.sort_unstable();
        want.dedup();
        let stale: Vec<u32> = {
            let c = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            want.iter().copied().filter(|p| !c.get(p).is_some_and(|(at, _)| at.elapsed() < TTL)).collect()
        };
        let stale: Vec<u32> = if stale.is_empty() { stale } else {
            let list = stale.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
            let ps = super::out("/bin/ps", &["-o", "pid=,rss=,etime=", "-p", &list], 4).await;
            let info: HashMap<u32, (u64, u64)> = ps.lines().filter_map(|l| {
                let mut t = l.split_whitespace();
                Some((t.next()?.parse().ok()?, (t.next()?.parse().ok()?, etime_secs(t.next()?)?)))
            }).collect();
            eligible(&stale, &info)
        };
        let now_s = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        if !stale.is_empty() && claim_slot(&slot_dir(), now_s) {
            let args: Vec<String> = stale.iter().flat_map(|p| ["-p".to_string(), p.to_string()]).collect();
            let refs: Vec<&str> = args.iter().map(String::as_str).collect();
            let mut got = parse_footprint(&super::out("/usr/bin/footprint", &refs, 8).await);
            let missing: Vec<u32> = stale.iter().copied().filter(|p| got.get(p).copied().unwrap_or(0.0) == 0.0).take(TOP_MAX).collect();
            if !missing.is_empty() {
                let mut a: Vec<String> = vec!["-l".into(), "1".into()];
                a.extend(missing.iter().flat_map(|p| ["-pid".to_string(), p.to_string()]));
                a.extend(["-stats".into(), "pid,mem".into()]);
                let refs: Vec<&str> = a.iter().map(String::as_str).collect();
                let top = super::out("/usr/bin/top", &refs, 8).await;
                for p in &missing {
                    let mb = parse_top_mem(&top, *p);
                    if mb > 0.0 {
                        got.insert(*p, mb);
                    }
                }
            }
            let mut c = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            let now = Instant::now();
            for p in &stale {
                // 0 = not read: tried again after the TTL
                c.insert(*p, (now, got.get(p).copied().unwrap_or(0.0)));
            }
            c.retain(|_, (at, _)| at.elapsed() < TTL * 10);
        }
        let c = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        want.into_iter().filter_map(|p| c.get(&p).filter(|(_, mb)| *mb > 0.0).map(|(_, mb)| (p, *mb))).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_big_old_pids_and_at_most_max() {
        let mut info = HashMap::new();
        info.insert(1, ((MIN_RSS_MB - 1) * 1024, 3600));
        info.insert(2, (2000 * 1024, MIN_AGE_S - 1));
        let big: Vec<u32> = (100..100 + MAX_PIDS as u32 + 6).collect();
        for (i, p) in big.iter().enumerate() { info.insert(*p, ((MIN_RSS_MB + 10 + i as u64) * 1024, 600)); }
        let mut all = vec![1, 2, 3];
        all.extend(&big);
        let got = eligible(&all, &info);
        assert_eq!(got.len(), MAX_PIDS);
        assert!(got.iter().all(|p| *p >= 100 + 6));
        assert_eq!(etime_secs("4-19:32:05"), Some(4 * 86400 + 19 * 3600 + 32 * 60 + 5));
        assert_eq!(etime_secs("00:29"), Some(29));
    }

    #[test]
    fn one_run_per_window() {
        let dir = std::env::temp_dir().join(format!("fpslot-{}", std::process::id()));
        let t0 = 7_000_000 * INTERVAL_S;
        assert!(claim_slot(&dir, t0));
        for i in 1..INTERVAL_S { assert!(!claim_slot(&dir, t0 + i)); }
        assert!(claim_slot(&dir, t0 + INTERVAL_S));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_footprint_lines_in_every_unit() {
        let out = "node [123]: 64-bit    Footprint: 350 MB (16384 bytes per page)\nfoo [7]: 64-bit    Footprint: 2048 KB\nbar [9]: x Footprint: 1.5 GB\nnoise [x]: Footprint: 1 MB\n";
        let m = parse_footprint(out);
        assert_eq!(m[&123], 350.0);
        assert_eq!(m[&7], 2.0);
        assert_eq!(m[&9], 1536.0);
        assert_eq!(m.len(), 3);
    }

    #[test]
    fn parses_top_memory_with_units_and_trend_marks() {
        let out = "PID    MEM\n4242   64M+\n77     1G\n5      512K-\n";
        assert_eq!(parse_top_mem(out, 4242), 64.0);
        assert_eq!(parse_top_mem(out, 77), 1024.0);
        assert_eq!(parse_top_mem(out, 5), 0.5);
        assert_eq!(parse_top_mem(out, 1), 0.0);
    }
}
