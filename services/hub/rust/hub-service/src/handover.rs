//! Il passaggio da un worker al suo successore, visto dal worker: i fermi di processo (rinnovi, scritture), il listener
//! che si può mettere in pausa, il canale di controllo col supervisore (`supervise.rs`).
//!
//! Un worker che ha passato il posto è «congelato»: finisce le risposte che sta dando ma non scrive più nessun file
//! dello stato, perché il successore lo sta già scrivendo. I fermi sono di processo e non di `Sb` perché le scritture
//! passano da funzioni libere (`sb::write_atomic`) e in un processo lo stato è uno solo.
use std::os::fd::{FromRawFd, RawFd};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
use tokio::sync::watch;

/// I descrittori passati dal supervisore: il controllo, poi i listener nell'ordine di `binds`.
pub const FDS_ENV: &str = "HUB_WORKER_FDS";

static FROZEN: AtomicBool = AtomicBool::new(false);
static RETIRING: AtomicBool = AtomicBool::new(false);
static HOLD_REFRESH: AtomicBool = AtomicBool::new(false);
static REFRESHING: AtomicUsize = AtomicUsize::new(0);
static WRITES: AtomicUsize = AtomicUsize::new(0);

/// Il posto è del successore: niente scritture.
pub fn frozen() -> bool {
    FROZEN.load(Ordering::SeqCst)
}

pub fn set_frozen(v: bool) {
    FROZEN.store(v, Ordering::SeqCst);
}

/// Il successore risponde già: qui si finisce e basta.
pub fn retiring() -> bool {
    RETIRING.load(Ordering::SeqCst)
}

pub fn set_retiring() {
    RETIRING.store(true, Ordering::SeqCst);
}

pub fn hold_refresh(v: bool) {
    HOLD_REFRESH.store(v, Ordering::SeqCst);
}

/// Un rinnovo in corso: un refresh token si spende una volta sola, quindi il passaggio aspetta che sia scritto su disco.
pub struct RefreshGuard;

impl Drop for RefreshGuard {
    fn drop(&mut self) {
        REFRESHING.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Chi vuole rinnovare mentre si passa il posto aspetta l'esito: o il posto resta qui, o si è congelati. Fra la lettura
/// del fermo e il conteggio non c'è un punto di attesa, e il runtime ha un thread solo.
pub async fn refresh_turn() -> RefreshGuard {
    while HOLD_REFRESH.load(Ordering::SeqCst) && !frozen() {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    REFRESHING.fetch_add(1, Ordering::SeqCst);
    RefreshGuard
}

/// Una richiesta API che può scrivere lo stato: il congelamento aspetta che abbia finito.
pub struct WriteGuard;

impl WriteGuard {
    pub fn begin() -> WriteGuard {
        WRITES.fetch_add(1, Ordering::SeqCst);
        WriteGuard
    }
}

impl Drop for WriteGuard {
    fn drop(&mut self) {
        WRITES.fetch_sub(1, Ordering::SeqCst);
    }
}

async fn wait_zero(n: &AtomicUsize, max: Duration) -> bool {
    let end = tokio::time::Instant::now() + max;
    while n.load(Ordering::SeqCst) != 0 {
        if tokio::time::Instant::now() >= end {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    true
}

pub async fn refreshes_done(max: Duration) -> bool {
    wait_zero(&REFRESHING, max).await
}

pub async fn writes_done(max: Duration) -> bool {
    wait_zero(&WRITES, max).await
}

/// Un listener che accetta solo quando `open` è vero: in pausa le connessioni restano nella coda del kernel, dove le
/// prende il successore (stesso socket) o di nuovo questo, se il passaggio non riesce.
pub struct GatedListener {
    inner: tokio::net::TcpListener,
    open: watch::Receiver<bool>,
}

impl GatedListener {
    pub fn new(l: std::net::TcpListener, open: watch::Receiver<bool>) -> std::io::Result<GatedListener> {
        l.set_nonblocking(true)?;
        Ok(GatedListener { inner: tokio::net::TcpListener::from_std(l)?, open })
    }
}

impl axum::serve::Listener for GatedListener {
    type Io = tokio::net::TcpStream;
    type Addr = std::net::SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        loop {
            if !*self.open.borrow_and_update() {
                if self.open.changed().await.is_err() {
                    std::future::pending::<()>().await;
                }
                continue;
            }
            tokio::select! {
                biased;
                c = self.open.changed() => if c.is_err() { std::future::pending::<()>().await },
                r = self.inner.accept() => match r {
                    Ok(t) => return t,
                    Err(e) => {
                        // come axum: un client che se ne va non conta, i descrittori finiti si aspettano
                        use std::io::ErrorKind::{ConnectionAborted, ConnectionRefused, ConnectionReset};
                        if !matches!(e.kind(), ConnectionAborted | ConnectionRefused | ConnectionReset) {
                            eprintln!("accept: {e}");
                            tokio::time::sleep(Duration::from_millis(200)).await;
                        }
                    }
                },
            }
        }
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        self.inner.local_addr()
    }
}

/// Cosa arriva dal supervisore.
#[derive(Debug, PartialEq)]
pub enum Order {
    /// Aprire lo stato e cominciare ad accettare.
    Go,
    /// Il posto è confermato: partono i lavori di fondo.
    Settle,
    /// Passare il posto: fermo, su disco, congelato.
    Handover,
    /// Il successore non ce l'ha fatta: si torna come prima.
    Resume,
    /// Il successore risponde: finire e uscire.
    Drain,
    /// Spegnersi adesso, salvando.
    Stop,
    /// Il supervisore non c'è più.
    Gone,
}

/// Il canale col supervisore, righe di testo nei due versi: «numero parola». La risposta porta il numero dell'ordine, così
/// quella a un passaggio abbandonato non passa per la risposta al successivo.
pub struct Control {
    lines: Lines<BufReader<OwnedReadHalf>>,
    tx: OwnedWriteHalf,
    order: u64,
}

/// I descrittori ereditati, con CLOEXEC rimesso: i figli del worker (node, ssh, security) non devono tenere aperte le
/// porte del proxy dopo che lui è uscito. La variabile si toglie per lo stesso motivo. Da chiamare con un thread solo.
pub fn inherited_fds() -> Option<Vec<RawFd>> {
    let raw = std::env::var(FDS_ENV).ok()?;
    // SAFETY: si è ancora all'inizio di main, un thread solo.
    unsafe { std::env::remove_var(FDS_ENV) };
    let fds: Vec<RawFd> = raw.split(',').filter_map(|s| s.parse().ok()).collect();
    for fd in &fds {
        // SAFETY: fcntl(2) su un numero di descrittore; se non è valido torna -1 e basta.
        if unsafe { libc::fcntl(*fd, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
            eprintln!("descrittore {fd} non ereditato");
            return None;
        }
    }
    (fds.len() >= 2).then_some(fds)
}

/// SAFETY del chiamante: ogni descrittore di `fds` (dal secondo in poi) è un listener di questo processo, preso una volta.
pub unsafe fn listeners_from(fds: &[RawFd]) -> Vec<std::net::TcpListener> {
    fds.iter().skip(1).map(|fd| unsafe { std::net::TcpListener::from_raw_fd(*fd) }).collect()
}

impl Control {
    /// SAFETY del chiamante: `fd` è il capo del worker del canale, preso una volta. Va chiamata dentro il runtime.
    pub unsafe fn from_fd(fd: RawFd) -> std::io::Result<Control> {
        let s = unsafe { std::os::unix::net::UnixStream::from_raw_fd(fd) };
        s.set_nonblocking(true)?;
        let (rx, tx) = tokio::net::UnixStream::from_std(s)?.into_split();
        Ok(Control { lines: BufReader::new(rx).lines(), tx, order: 0 })
    }

    pub async fn say(&mut self, word: &str) {
        let _ = self.tx.write_all(format!("{} {word}\n", self.order).as_bytes()).await;
    }

    /// Una parola che questo binario non conosce (un supervisore più nuovo) si salta.
    pub async fn next(&mut self) -> Order {
        loop {
            match self.lines.next_line().await {
                Ok(Some(l)) => {
                    let (n, word) = l.trim().split_once(' ').unwrap_or(("0", l.trim()));
                    self.order = n.parse().unwrap_or(0);
                    match word {
                        "go" => return Order::Go,
                        "settle" => return Order::Settle,
                        "handover" => return Order::Handover,
                        "resume" => return Order::Resume,
                        "drain" => return Order::Drain,
                        "stop" => return Order::Stop,
                        _ => {}
                    }
                }
                _ => return Order::Gone,
            }
        }
    }
}

/// `open` in pausa o riaperto, dallo stesso posto per tutti i listener.
pub fn gate(open: bool) -> (watch::Sender<bool>, watch::Receiver<bool>) {
    watch::channel(open)
}

/// Un worker rimasto senza supervisore tiene occupate le porte che il supervisore nuovo deve aprire. Di solito se ne
/// accorge dal canale e si spegne in ordine; se il suo thread è bloccato (il portachiavi, un file grosso) lo fa questo.
pub fn exit_with_parent() {
    let parent = std::os::unix::process::parent_id();
    std::thread::spawn(move || {
        while std::os::unix::process::parent_id() == parent {
            std::thread::sleep(Duration::from_secs(1));
        }
        std::thread::sleep(Duration::from_secs(5));
        std::process::exit(1);
    });
}
