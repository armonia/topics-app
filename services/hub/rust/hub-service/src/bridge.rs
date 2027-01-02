//! Letture pesanti a richiesta (traccia R3): il calcolo che sta nei moduli dell'hub (board, Mac, censimento processi,
//! servizi, previsione, avvisi) lo fa `bin/hub-read.mjs` in un processo che vive il tempo di una lettura. Il servizio
//! lo chiama solo se qualcuno legge, tiene la copia per TTL (per i processi 30 s), una chiamata alla volta per percorso,
//! e in caso di errore serve l'ultima copia buona.
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tokio::process::Command;
use tokio::sync::Mutex;

pub struct Fresh {
    pub status: u16,
    pub body: String,
    pub stale: bool,
}

struct Entry {
    at: Instant,
    status: u16,
    body: String,
}

#[derive(Default)]
struct Slot {
    entry: Mutex<Option<Entry>>,
    /// Una sola lettura in volo per percorso, anche quando nessuno la aspetta (rinfresco dietro).
    busy: AtomicBool,
}

/// Una copia più vecchia di così non si serve più: meglio aspettare la lettura nuova.
const MAX_STALE: Duration = Duration::from_secs(600);

#[derive(Clone)]
pub struct Bridge {
    node: String,
    script: PathBuf,
    timeout: Duration,
    cache: Arc<Mutex<HashMap<String, Arc<Slot>>>>,
}

/// Quanto vale una copia: il censimento processi si rifà al più ogni 30 s, le altre letture secondo quanto cambiano.
/// La board costa un giro di consumi intero (decine di secondi di CPU): copia lunga.
pub fn ttl_for(path: &str) -> Duration {
    let p = path.split('?').next().unwrap_or(path);
    Duration::from_secs(match p {
        "/api/mac/procs" => 30,
        "/api/board" => 120,
        "/api/services" => 60,
        "/api/pc" => 50,
        "/api/mac/trust" => 120,
        // Polled all day and each miss starts a Node process: the stale copy is served at once, so a longer life
        // only means fewer starts.
        "/api/overview" => 120,
        "/api/mac" | "/api/machines" => 15,
        // Z1: i giri del Node residente non ci sono più. Gli agenti vivi costano una scansione intera (footprint, ps):
        // la stessa copia di 45 s che teneva l'hub; report e sessioni pesanti sono copie del job di 5 min.
        "/api/live" => 45,
        "/api/projects" | "/api/heavy" | "/api/policy" => 60,
        // agents-doctor: secondi, minuti col Mac carico; l'esito vale 5 minuti
        "/api/contesto" => 300,
        _ => 30,
    })
}

impl Bridge {
    pub fn new(hub_dir: PathBuf) -> Self {
        let node = std::env::var("HUB_NODE").unwrap_or_else(|_| {
            ["/opt/homebrew/bin/node", "/usr/local/bin/node"].iter().find(|p| std::path::Path::new(p).exists()).unwrap_or(&"node").to_string()
        });
        Bridge { node, script: hub_dir.join("bin/hub-read.mjs"), timeout: Duration::from_secs(120), cache: Default::default() }
    }

    async fn run(&self, path: &str) -> Result<(u16, String), String> {
        self.run_with(path, None).await
    }

    /// Una scrittura che solo i moduli dell'hub sanno fare (POST): un processo, nessuna copia.
    pub async fn post(&self, path: &str, body: &[u8]) -> Result<(u16, String), String> {
        let answer = self.run_with(path, Some(body.to_vec())).await;
        // a used reset changes the quotas: the kept overview is old, whatever the answer says
        if path == "/api/reset-credits/use" {
            self.cache.lock().await.remove("/api/overview");
        }
        answer
    }

    async fn run_with(&self, path: &str, body: Option<Vec<u8>>) -> Result<(u16, String), String> {
        use tokio::io::AsyncWriteExt;
        let mut cmd = Command::new(&self.node);
        cmd.arg(&self.script).arg(path).kill_on_drop(true).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
        if body.is_some() {
            cmd.arg("--post").stdin(std::process::Stdio::piped());
        } else {
            cmd.stdin(std::process::Stdio::null());
        }
        let mut child = cmd.spawn().map_err(|e| e.to_string())?;
        if let (Some(b), Some(mut w)) = (body, child.stdin.take()) {
            let _ = w.write_all(&b).await;
        }
        let out = tokio::time::timeout(self.timeout, child.wait_with_output()).await.map_err(|_| "lettura scaduta".to_string())?.map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
        let v: Value = serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())?;
        Ok((v["status"].as_u64().unwrap_or(500) as u16, v["body"].as_str().unwrap_or("").to_string()))
    }

    async fn refresh(&self, slot: &Slot, path: &str) -> Result<Fresh, String> {
        let r = self.run(path).await;
        // prima la copia, poi il via libera: chi aspetta e vede `busy` libero deve trovare la copia, non rifare la lettura
        if let Ok((status, body)) = &r {
            *slot.entry.lock().await = Some(Entry { at: Instant::now(), status: *status, body: body.clone() });
        }
        slot.busy.store(false, Ordering::SeqCst);
        let (status, body) = r?;
        Ok(Fresh { status, body, stale: false })
    }

    /// Copia valida: subito. Copia scaduta ma non vecchissima: subito anche questa, e la lettura nuova parte dietro.
    /// Nessuna copia (o troppo vecchia): si aspetta la lettura, e chi arriva nel frattempo la aspetta con lei.
    pub async fn get(&self, path: &str) -> Result<Fresh, String> {
        let slot = self.cache.lock().await.entry(path.to_string()).or_default().clone();
        loop {
            let seen = slot.entry.lock().await.as_ref().map(|c| (c.at.elapsed(), c.status, c.body.clone()));
            if let Some((age, status, body)) = &seen {
                if *age < ttl_for(path) {
                    return Ok(Fresh { status: *status, body: body.clone(), stale: false });
                }
                if *age < MAX_STALE {
                    if !slot.busy.swap(true, Ordering::SeqCst) {
                        let (me, slot2, p) = (self.clone(), slot.clone(), path.to_string());
                        tokio::spawn(async move {
                            let _ = me.refresh(&slot2, &p).await;
                        });
                    }
                    return Ok(Fresh { status: *status, body: body.clone(), stale: true });
                }
            }
            if !slot.busy.swap(true, Ordering::SeqCst) {
                // la lettura gira in un task suo: se chi l'ha chiesta se ne va (hub-core aspetta 20 s, un client chiude),
                // il future non viene buttato a metà e `busy` torna libero. Prima restava preso per sempre e ogni lettura
                // dopo su quel percorso aspettava all'infinito (Z1, 14/11: /api/live senza risposta col Mac carico).
                let (me, slot2, p) = (self.clone(), slot.clone(), path.to_string());
                let done = tokio::spawn(async move { me.refresh(&slot2, &p).await }).await.unwrap_or_else(|e| Err(e.to_string()));
                return match done {
                    Ok(f) => Ok(f),
                    Err(e) => match seen {
                        Some((_, status, body)) => Ok(Fresh { status, body, stale: true }),
                        None => Err(e),
                    },
                };
            }
            // un'altra lettura è in volo: si riprova fra poco, la copia nuova sarà pronta
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Chi chiede una lettura e se ne va prima della fine (hub-core aspetta 20 s) non deve lasciare il percorso bloccato.
    #[tokio::test(flavor = "current_thread")]
    async fn a_dropped_reader_does_not_lock_the_path() {
        let dir = std::env::temp_dir().join(format!("bridge-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("lenta.sh");
        std::fs::write(&script, "sleep 1; printf '{\"status\":200,\"body\":\"ok\"}'\n").unwrap();
        let b = Bridge { node: "/bin/sh".into(), script, timeout: Duration::from_secs(10), cache: Default::default() };
        // il primo lettore si stanca dopo 100 ms
        let _ = tokio::time::timeout(Duration::from_millis(100), b.get("/api/live")).await;
        let got = tokio::time::timeout(Duration::from_secs(5), b.get("/api/live")).await.expect("il percorso è rimasto bloccato");
        assert_eq!(got.unwrap().body, "ok");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// @covers HUBBR-24
    #[test]
    fn the_polled_overview_outlives_the_polls() {
        // Topics asks every 30 s: a copy that lives less than two polls starts a Node process each time
        assert!(ttl_for("/api/overview?x=1") >= Duration::from_secs(60));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_used_reset_drops_the_kept_overview() {
        let dir = std::env::temp_dir().join(format!("bridge-reset-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("count.sh");
        // every read answers how many processes ran before it
        let runs = dir.join("runs");
        std::fs::write(&script, format!("echo x >> '{0}'; printf '{{\"status\":200,\"body\":\"%s\"}}' $(wc -l < '{0}')\n", runs.display())).unwrap();
        let b = Bridge { node: "/bin/sh".into(), script, timeout: Duration::from_secs(10), cache: Default::default() };
        assert_eq!(b.get("/api/overview").await.unwrap().body, "1");
        assert_eq!(b.get("/api/overview").await.unwrap().body, "1");
        b.post("/api/reset-credits/use", b"{}").await.unwrap();
        assert_eq!(b.get("/api/overview").await.unwrap().body, "3");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
