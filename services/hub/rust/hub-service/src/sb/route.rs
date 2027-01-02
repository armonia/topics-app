//! Seconda strada verso Anthropic. Il router di casa a volte scambia il traffico del Mac per un attacco e blocca la coppia
//! «Mac -> api.anthropic.com» finché non lo si riavvia (27/12: 3 ore e 200 turni persi). Il blocco vale per un solo
//! indirizzo della rete di casa: passando da un altro computer (un proxy SOCKS su questa macchina, tenuto da ssh) si esce.
//! L'indirizzo del proxy sta in `fallback-proxy` nella cartella dello stato; senza il file tutto resta com'era.
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

/// Ogni quanto si riprova la via diretta mentre si esce dall'altra. Rado: il blocco non scade finché si insiste.
const PROBE_EVERY_MS: u64 = 10 * 60_000;

pub struct Route {
    direct: reqwest::Client,
    alt: Option<reqwest::Client>,
    /// host:porta della via diretta, per la prova.
    target: String,
    /// 0 = via diretta; altrimenti epoch ms della prossima prova della via diretta.
    next_probe: Arc<AtomicU64>,
}

/// Cosa è cambiato con questa richiesta, per il registro.
#[derive(Debug, PartialEq)]
pub enum Switched {
    No,
    ToAlt,
}

fn now() -> u64 {
    super::now_ms() as u64
}

fn target_of(upstream: &str) -> String {
    reqwest::Url::parse(upstream)
        .ok()
        .and_then(|u| Some(format!("{}:{}", u.host_str()?, u.port_or_known_default()?)))
        .unwrap_or_default()
}

impl Route {
    pub fn new(direct: reqwest::Client, state: &Path, upstream: &str) -> Route {
        let alt = std::fs::read_to_string(state.join("fallback-proxy"))
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .and_then(|url| reqwest::Proxy::all(&url).ok())
            .and_then(|p| super::upstream_builder().proxy(p).build().ok());
        Route { direct, alt, target: target_of(upstream), next_probe: Default::default() }
    }

    /// Manda la richiesta dalla via buona. `build` la costruisce da capo per ogni tentativo. Si cambia via solo se la
    /// connessione non si è aperta: in quel caso la richiesta non è mai partita e ripeterla non può farla due volte.
    pub async fn send(&self, build: impl Fn(&reqwest::Client) -> reqwest::RequestBuilder) -> (reqwest::Result<reqwest::Response>, Switched) {
        let Some(alt) = &self.alt else { return (build(&self.direct).send().await, Switched::No) };
        if self.next_probe.load(Ordering::SeqCst) != 0 {
            self.probe_if_due();
            match build(alt).send().await {
                Err(e) if e.is_connect() => self.next_probe.store(0, Ordering::SeqCst),
                r => return (r, Switched::No),
            }
        }
        let first = match build(&self.direct).send().await {
            Err(e) if e.is_connect() => e,
            r => return (r, Switched::No),
        };
        match build(alt).send().await {
            // anche l'altra strada è chiusa (rete giù del tutto): vale l'errore della via diretta, decide il freno
            Err(e) if e.is_connect() => (Err(first), Switched::No),
            r => {
                let was = self.next_probe.swap(now() + PROBE_EVERY_MS, Ordering::SeqCst);
                (r, if was == 0 { Switched::ToAlt } else { Switched::No })
            }
        }
    }

    /// Una sola prova per volta, in disparte: nessuna richiesta aspetta il tempo morto di una connessione bloccata.
    fn probe_if_due(&self) {
        let due = self.next_probe.load(Ordering::SeqCst);
        if due == 0 || now() < due {
            return;
        }
        if self.next_probe.compare_exchange(due, now() + PROBE_EVERY_MS, Ordering::SeqCst, Ordering::SeqCst).is_err() {
            return;
        }
        let (target, flag) = (self.target.clone(), self.next_probe.clone());
        tokio::spawn(async move {
            if let Ok(Ok(_)) = tokio::time::timeout(Duration::from_secs(5), tokio::net::TcpStream::connect(&target)).await {
                flag.store(0, Ordering::SeqCst);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_probe_goes_to_the_upstream_host() {
        assert_eq!(target_of("https://api.anthropic.com"), "api.anthropic.com:443");
        assert_eq!(target_of("http://127.0.0.1:8123/"), "127.0.0.1:8123");
    }

    #[tokio::test]
    async fn the_direct_way_comes_back_when_the_probe_connects() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let r = Route { direct: reqwest::Client::new(), alt: None, target: l.local_addr().unwrap().to_string(), next_probe: Arc::new(AtomicU64::new(1)) };
        r.probe_if_due();
        for _ in 0..100 {
            if r.next_probe.load(Ordering::SeqCst) == 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the direct way was reachable and stayed off");
    }

    #[tokio::test]
    async fn the_direct_way_stays_off_while_it_does_not_connect() {
        // port 1: nobody listens there, while a port just freed can be taken by another test of this binary
        let closed = "127.0.0.1:1".to_string();
        let r = Route { direct: reqwest::Client::new(), alt: None, target: closed, next_probe: Arc::new(AtomicU64::new(1)) };
        r.probe_if_due();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(r.next_probe.load(Ordering::SeqCst) > now());
    }
}
