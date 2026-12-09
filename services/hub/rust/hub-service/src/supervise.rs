//! Il supervisore: il processo che launchd (o systemd) avvia. Tiene il blocco dello stato e le porte, e fa girare un
//! worker: lo stesso binario, che eredita i listener. Con SIGHUP ne avvia uno nuovo dal file su disco e gli passa il
//! posto: le connessioni aspettano nella coda del kernel per il tempo del passaggio, le risposte in corso le finisce il
//! worker vecchio. Niente rete e niente stato qui dentro: meno fa, meno volte va riavviato lui (quello sì, con un taglio).
use crate::handover::FDS_ENV;
use std::collections::VecDeque;
use std::io::{Error, Write};
use std::net::TcpListener;
use std::os::fd::{AsRawFd, RawFd};
use std::path::PathBuf;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
use tokio::process::{Child, Command};
use tokio::signal::unix::{SignalKind, signal};

/// Avvio di un worker fino a «sono pronto ad aprire lo stato», e da lì fino a «rispondo».
const START_MAX: Duration = Duration::from_secs(20);
/// Un rinnovo OAuth con tutti i suoi tentativi sta sotto i 40 s e un giro del freno sotto i 30: il passaggio li aspetta,
/// sempre accettando.
const HANDOVER_MAX: Duration = Duration::from_secs(100);
/// launchd manda SIGKILL 5 s dopo SIGTERM.
const STOP_MAX: Duration = Duration::from_millis(4000);
/// Dopo tanti worker di fila morti appena partiti si esce: con le porte aperte e nessuno che accetta i client restano
/// appesi, a porte chiuse se ne accorgono subito (e chi guarda launchd vede il codice d'uscita).
const QUICK_DEATHS_MAX: u32 = 5;
const QUICK: Duration = Duration::from_secs(30);

pub struct Supervisor {
    pub args: Vec<String>,
    pub state: PathBuf,
    pub lock: PathBuf,
    pub listeners: Vec<TcpListener>,
    /// Letto all'avvio: su Linux, dopo la sostituzione del file, `current_exe` direbbe «(deleted)».
    pub exe: PathBuf,
}

struct Worker {
    child: Child,
    pid: u32,
    lines: Lines<BufReader<OwnedReadHalf>>,
    tx: OwnedWriteHalf,
    /// Il numero dell'ultimo ordine: vale solo la risposta che lo porta.
    sent: u64,
}

impl Worker {
    async fn order(&mut self, word: &str) {
        self.sent += 1;
        let _ = self.tx.write_all(format!("{} {word}\n", self.sent).as_bytes()).await;
    }

    /// La risposta all'ultimo ordine; `Err` se tarda troppo o se il worker è uscito. Quelle a un ordine di prima (un
    /// «handed» arrivato dopo che il passaggio era stato abbandonato) si saltano.
    async fn answer(&mut self, max: Duration) -> Result<String, String> {
        let end = tokio::time::Instant::now() + max;
        loop {
            let line = tokio::select! {
                biased;
                l = self.lines.next_line() => match l {
                    Ok(Some(l)) => l,
                    _ => return Err(format!("il worker {} ha chiuso il canale", self.pid)),
                },
                s = self.child.wait() => return Err(format!("il worker {} è uscito ({})", self.pid, s.map(|s| s.to_string()).unwrap_or_default())),
                _ = tokio::time::sleep_until(end) => return Err(format!("il worker {} non risponde da {} s", self.pid, max.as_secs())),
            };
            match line.trim().split_once(' ') {
                Some((n, word)) if n.parse() == Ok(self.sent) => return Ok(word.to_string()),
                _ => {}
            }
        }
    }

    async fn expect(&mut self, word: &str, max: Duration) -> Result<(), String> {
        match self.answer(max).await? {
            w if w == word => Ok(()),
            w => Err(format!("il worker {} ha detto «{w}» invece di «{word}»", self.pid)),
        }
    }
}

impl Worker {
    /// Il passaggio non è riuscito.
    async fn back_to_work(&mut self) {
        self.order("resume").await;
        let _ = self.answer(Duration::from_secs(10)).await;
    }
}

impl Supervisor {
    fn log(&self, line: &str) {
        let line = format!("supervisore: {line}");
        eprintln!("{line}");
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(self.state.join("hub-service.log")) {
            let _ = writeln!(f, "{line}");
        }
    }

    fn spawn(&self) -> Result<Worker, String> {
        let (ours, theirs) = std::os::unix::net::UnixStream::pair().map_err(|e| e.to_string())?;
        let fds: Vec<RawFd> = std::iter::once(theirs.as_raw_fd()).chain(self.listeners.iter().map(|l| l.as_raw_fd())).collect();
        let list = fds.iter().map(|f| f.to_string()).collect::<Vec<_>>().join(",");
        let mut c = Command::new(&self.exe);
        c.args(&self.args[1..]).env(FDS_ENV, list).kill_on_drop(true);
        // SAFETY: fra fork ed exec solo fcntl(2), che è async-signal-safe; `fds` è già allocato.
        unsafe {
            c.pre_exec(move || {
                for fd in &fds {
                    if libc::fcntl(*fd, libc::F_SETFD, 0) < 0 {
                        return Err(Error::last_os_error());
                    }
                }
                Ok(())
            });
        }
        let child = c.spawn().map_err(|e| format!("{}: {e}", self.exe.display()))?;
        drop(theirs);
        let pid = child.id().unwrap_or(0);
        ours.set_nonblocking(true).map_err(|e| e.to_string())?;
        let (rx, tx) = tokio::net::UnixStream::from_std(ours).map_err(|e| e.to_string())?.into_split();
        Ok(Worker { child, pid, lines: BufReader::new(rx).lines(), tx, sent: 0 })
    }

    /// Un worker dal nulla: nessuno a cui prendere il posto.
    async fn start(&self) -> Result<Worker, String> {
        let mut w = self.spawn()?;
        w.expect("standby", START_MAX).await?;
        w.order("go").await;
        w.expect("ready", START_MAX).await?;
        w.order("settle").await;
        Ok(w)
    }

    /// Il passaggio. `Ok` = il nuovo risponde e il vecchio sta finendo. `Err` = il vecchio è rimasto al suo posto.
    async fn pass(&self, old: &mut Worker) -> Result<Worker, String> {
        let mut new = self.spawn()?;
        if let Err(e) = new.expect("standby", START_MAX).await {
            let _ = new.child.kill().await;
            return Err(e);
        }
        old.order("handover").await;
        match old.answer(HANDOVER_MAX).await {
            Ok(w) if w == "handed" => {}
            r => {
                let _ = new.child.kill().await;
                old.back_to_work().await;
                return Err(r.unwrap_or_else(|e| e));
            }
        }
        // fino a «settle» il nuovo ha aperto lo stato ma non accetta e non scrive: ucciderlo qui non taglia niente
        new.order("go").await;
        if let Err(e) = new.expect("ready", START_MAX).await {
            let _ = new.child.kill().await;
            old.back_to_work().await;
            return Err(e);
        }
        new.order("settle").await;
        old.order("drain").await;
        Ok(new)
    }

    /// Chi sta al lavoro e com'è andato l'ultimo passaggio: lo legge `scripts/hub-reload.sh`.
    fn report(&self, worker: u32, generation: u64, last: Option<(Result<u32, String>, u32)>) {
        let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
        let mut v = serde_json::json!({"supervisor": std::process::id(), "worker": worker, "generation": generation, "at": at});
        if let Some((r, from)) = last {
            v["reload"] = match r {
                Ok(to) => serde_json::json!({"ok": true, "from": from, "to": to, "at": at}),
                Err(e) => serde_json::json!({"ok": false, "from": from, "error": e, "at": at}),
            };
        }
        let file = self.state.join("hub-service.workers.json");
        let tmp = self.state.join(format!("hub-service.workers.json.tmp-{}", std::process::id()));
        if std::fs::write(&tmp, v.to_string()).is_ok() {
            let _ = std::fs::rename(&tmp, &file);
        }
    }

    /// Non torna: esce col processo.
    pub fn run(self) -> ! {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("runtime");
        let code = rt.block_on(self.serve());
        let _ = std::fs::remove_file(&self.lock);
        std::process::exit(code);
    }

    async fn serve(&self) -> i32 {
        let mut term = signal(SignalKind::terminate()).expect("sigterm");
        let mut int = signal(SignalKind::interrupt()).expect("sigint");
        let mut hup = signal(SignalKind::hangup()).expect("sighup");
        let mut retired: VecDeque<Worker> = VecDeque::new();
        let mut generation = 0u64;
        let mut backoff = Duration::from_millis(300);
        let mut quick_deaths = 0u32;
        loop {
            if quick_deaths >= QUICK_DEATHS_MAX {
                self.log(&format!("{quick_deaths} worker di fila morti appena partiti: esco"));
                self.stop(None, &mut retired).await;
                return 1;
            }
            let started = Instant::now();
            let first = tokio::select! {
                w = self.start() => w,
                _ = term.recv() => { self.stop(None, &mut retired).await; return 0 }
                _ = int.recv() => { self.stop(None, &mut retired).await; return 0 }
            };
            let mut active = match first {
                Ok(w) => w,
                Err(e) => {
                    self.log(&format!("avvio non riuscito: {e}; riprovo fra {} ms", backoff.as_millis()));
                    quick_deaths += 1;
                    tokio::select! {
                        _ = tokio::time::sleep(backoff) => {}
                        _ = term.recv() => { self.stop(None, &mut retired).await; return 0 }
                        _ = int.recv() => { self.stop(None, &mut retired).await; return 0 }
                    }
                    backoff = (backoff * 2).min(Duration::from_secs(10));
                    continue;
                }
            };
            generation += 1;
            self.log(&format!("worker {} al lavoro (generazione {generation}, {} ms)", active.pid, started.elapsed().as_millis()));
            self.report(active.pid, generation, None);
            let mut up = Instant::now();
            loop {
                tokio::select! {
                    _ = term.recv() => { self.stop(Some(active), &mut retired).await; return 0 }
                    _ = int.recv() => { self.stop(Some(active), &mut retired).await; return 0 }
                    s = active.child.wait() => {
                        self.log(&format!("worker {} uscito da solo ({}): ne avvio un altro", active.pid, s.map(|s| s.to_string()).unwrap_or_default()));
                        if up.elapsed() > QUICK {
                            backoff = Duration::from_millis(300);
                            quick_deaths = 0;
                        } else {
                            // uno che muore appena partito non si rilancia a raffica
                            quick_deaths += 1;
                            tokio::select! {
                                _ = tokio::time::sleep(backoff) => {}
                                _ = term.recv() => { self.stop(None, &mut retired).await; return 0 }
                                _ = int.recv() => { self.stop(None, &mut retired).await; return 0 }
                            }
                            backoff = (backoff * 2).min(Duration::from_secs(10));
                        }
                        break;
                    }
                    Some(i) = exited(&mut retired), if !retired.is_empty() => {
                        if let Some(w) = retired.remove(i) {
                            self.log(&format!("worker {} ha finito ed è uscito", w.pid));
                        }
                    }
                    _ = hup.recv() => {
                        let from = active.pid;
                        let t = Instant::now();
                        let r = tokio::select! {
                            r = self.pass(&mut active) => r,
                            _ = term.recv() => { self.stop(Some(active), &mut retired).await; return 0 }
                            _ = int.recv() => { self.stop(Some(active), &mut retired).await; return 0 }
                        };
                        match r {
                            Ok(new) => {
                                generation += 1;
                                self.log(&format!("posto passato da {from} a {} in {} ms (generazione {generation})", new.pid, t.elapsed().as_millis()));
                                self.report(new.pid, generation, Some((Ok(new.pid), from)));
                                retired.push_back(std::mem::replace(&mut active, new));
                                up = Instant::now();
                            }
                            Err(e) => {
                                self.log(&format!("passaggio non riuscito, resta {from}: {e}"));
                                self.report(from, generation, Some((Err(e), from)));
                            }
                        }
                    }
                }
            }
        }
    }

    async fn stop(&self, active: Option<Worker>, retired: &mut VecDeque<Worker>) {
        let end = tokio::time::Instant::now() + STOP_MAX;
        let mut all: Vec<Worker> = active.into_iter().chain(retired.drain(..)).collect();
        for w in &mut all {
            w.order("stop").await;
        }
        for mut w in all {
            if tokio::time::timeout_at(end, w.child.wait()).await.is_err() {
                let _ = w.child.start_kill();
            }
        }
        self.log("spento");
    }
}

/// L'indice del primo worker in congedo che è uscito.
async fn exited(retired: &mut VecDeque<Worker>) -> Option<usize> {
    use std::future::Future;
    let mut waits: Vec<_> = retired.iter_mut().map(|w| Box::pin(async move { let _ = w.child.wait().await; })).collect();
    std::future::poll_fn(|cx| {
        for (i, f) in waits.iter_mut().enumerate() {
            if f.as_mut().poll(cx).is_ready() {
                return std::task::Poll::Ready(Some(i));
            }
        }
        std::task::Poll::Pending
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn an_answer_to_an_abandoned_handover_is_not_taken_for_the_next_one() {
        let (ours, mut theirs) = std::os::unix::net::UnixStream::pair().unwrap();
        ours.set_nonblocking(true).unwrap();
        let (rx, tx) = tokio::net::UnixStream::from_std(ours).unwrap().into_split();
        let child = Command::new("sleep").arg("30").kill_on_drop(true).spawn().unwrap();
        let mut w = Worker { pid: child.id().unwrap(), child, lines: BufReader::new(rx).lines(), tx, sent: 0 };
        let soon = Duration::from_millis(200);
        w.order("handover").await;
        assert!(w.answer(soon).await.unwrap_err().contains("non risponde"));
        w.order("resume").await;
        assert!(w.answer(soon).await.is_err());
        theirs.write_all(b"1 handed\n2 resumed\n").unwrap();
        w.order("handover").await;
        assert!(w.answer(soon).await.is_err(), "«handed» è del passaggio di prima");
        theirs.write_all(b"3 handed\n").unwrap();
        assert_eq!(w.answer(soon).await.as_deref(), Ok("handed"));
    }
}
