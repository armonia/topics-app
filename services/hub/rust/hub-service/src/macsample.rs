//! Pagine rilette da disco e debito di memoria (`/api/mac`): servono un campione di almeno 60 s fa, quindi un processo
//! che vive il tempo di una lettura non può darli. Il servizio tiene un piccolo anello di campioni di vm_stat e swap,
//! ma solo finché qualcuno legge `/api/mac` (da 5 minuti in poi smette). Stessa formula di `swapVerdict` dell'hub.
use std::collections::VecDeque;

pub const WINDOW_MS: u64 = 60_000;
const KEEP_MS: u64 = 180_000;

#[derive(Debug, Clone, PartialEq)]
pub struct Sample {
    pub at_ms: u64,
    pub page_size: f64,
    pub swapins: f64,
    pub compressor_pages: f64,
    pub swap_used_mb: f64,
}

pub fn parse(vm_stat: &str, swapusage: &str, at_ms: u64) -> Option<Sample> {
    let page_size = vm_stat.split("page size of ").nth(1)?.split_whitespace().next()?.parse().unwrap_or(16384.0);
    let n = |label: &str| -> Option<f64> {
        let rest = vm_stat.lines().find_map(|l| l.strip_prefix(label)?.strip_prefix(':'))?;
        rest.trim().trim_end_matches('.').parse().ok()
    };
    let swap_used_mb = swapusage.split("used = ").nth(1)?.split('M').next()?.trim().parse().ok()?;
    Some(Sample { at_ms, page_size, swapins: n("Swapins")?, compressor_pages: n("Pages occupied by compressor")?, swap_used_mb })
}

/// vm_stat e `sysctl vm.swapusage` sono di macOS: altrove nessun campione (il verdetto resta vuoto, come prima
/// che l'anello avesse 60 s di storia), niente processi lanciati a vuoto ogni giro.
#[cfg(not(target_os = "macos"))]
pub fn take(_now_ms: u64) -> Option<Sample> {
    None
}

#[cfg(target_os = "macos")]
pub fn take(now_ms: u64) -> Option<Sample> {
    use std::process::Command;
    let out = |bin: &str, args: &[&str]| Command::new(bin).args(args).output().ok().map(|o| String::from_utf8_lossy(&o.stdout).into_owned());
    parse(&out("/usr/bin/vm_stat", &[])?, &out("/usr/sbin/sysctl", &["-n", "vm.swapusage"])?, now_ms)
}

#[derive(Default)]
pub struct Ring(pub VecDeque<Sample>);

impl Ring {
    pub fn push(&mut self, s: Sample) {
        while self.0.front().is_some_and(|f| s.at_ms.saturating_sub(f.at_ms) >= KEEP_MS) {
            self.0.pop_front();
        }
        self.0.push_back(s);
    }

    /// (pagine rilette al secondo, GB di debito al minuto) sull'ultima finestra di 60 s, o niente se ancora non c'è.
    pub fn verdict(&self, now_ms: u64) -> Option<(f64, f64)> {
        let last = self.0.back()?;
        let base = self.0.iter().rev().find(|s| s.at_ms + WINDOW_MS <= now_ms)?;
        if base.at_ms == last.at_ms || last.swapins < base.swapins {
            return None;
        }
        let secs = (last.at_ms - base.at_ms) as f64 / 1000.0;
        let pages = (last.swapins - base.swapins) / secs;
        let debt_gb = (last.compressor_pages - base.compressor_pages) * last.page_size / 1e9 + (last.swap_used_mb - base.swap_used_mb) / 1000.0;
        Some((pages, debt_gb * 60.0 / secs))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(at_ms: u64, swapins: f64, comp: f64, swap: f64) -> Sample {
        Sample { at_ms, page_size: 16384.0, swapins, compressor_pages: comp, swap_used_mb: swap }
    }

    #[test]
    fn same_formula_as_the_hub() {
        let mut r = Ring::default();
        r.push(s(0, 1000.0, 100_000.0, 2000.0));
        assert_eq!(r.verdict(30_000), None, "campione troppo giovane");
        r.push(s(60_000, 7000.0, 160_000.0, 2600.0));
        let (pages, debt) = r.verdict(60_000).unwrap();
        assert_eq!(pages, 100.0);
        // (60000 pagine * 16384 B = 0,983 GB) + 0,6 GB, su 60 s = al minuto
        assert!((debt - (60_000.0 * 16384.0 / 1e9 + 0.6)).abs() < 1e-9);
    }

    #[test]
    fn counter_reset_gives_nothing() {
        let mut r = Ring::default();
        r.push(s(0, 5000.0, 1.0, 1.0));
        r.push(s(61_000, 10.0, 1.0, 1.0));
        assert_eq!(r.verdict(61_000), None);
    }

    #[test]
    fn parses_the_real_tools() {
        let vm = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:      5436.\nPages occupied by compressor:   300.\nSwapins:     42.\n";
        let p = parse(vm, "total = 10240.00M  used = 9057.19M  free = 1182.81M  (encrypted)", 5).unwrap();
        assert_eq!((p.page_size, p.swapins, p.compressor_pages, p.swap_used_mb), (16384.0, 42.0, 300.0, 9057.19));
        #[cfg(target_os = "macos")]
        assert!(take(1).is_some(), "vm_stat e sysctl di questa macchina");
        #[cfg(not(target_os = "macos"))]
        assert!(take(1).is_none(), "fuori da macOS nessun campione");
    }
}
