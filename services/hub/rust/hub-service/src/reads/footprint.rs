//! Real memory per process (phys_footprint) in MB. `ps` RSS misses compressed memory, so one `footprint` call reads all
//! the pids at once; a process it cannot read (root's) falls back to one `top`. Each pid is read again after two minutes at
//! most: reading dozens of pids every few seconds was most of a core.
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const TTL: Duration = Duration::from_secs(120);
/// At most this many pids go to the `top` fallback (one `top` call samples the whole system).
pub const TOP_MAX: usize = 32;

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
        if !stale.is_empty() {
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
