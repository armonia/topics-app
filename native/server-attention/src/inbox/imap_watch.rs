//! `scripts/mail-adapters/lib/imap-watch.ts` and `imap-watch-connection.ts`: one read
//! only connection, IDLE, one bell per change. The signal is a doorbell, never
//! the truth.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot, watch};

use super::abort::Abort;
use crate::ports::inbox::BoxFuture;

/// IDLE is renewed every 25 minutes, under the 29 the RFC allows.
pub const IMAP_IDLE_RENEW_MS: u64 = 25 * 60_000;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(60);

pub type OnExists = Box<dyn Fn() + Send + Sync>;

pub trait ImapWatchConnection: Send + Sync {
    fn supports_idle(&self) -> bool;
    /// Opens the folder read only (EXAMINE).
    fn open(&self) -> BoxFuture<'_, Result<(), String>>;
    fn on_exists(&self, callback: OnExists);
    /// Resolves when the connection ends, for any reason.
    fn closed(&self) -> BoxFuture<'static, ()>;
    fn noop(&self) -> BoxFuture<'_, Result<(), String>>;
    fn close(&self) -> BoxFuture<'_, ()>;
}

pub struct ImapWatch<'a> {
    pub connect: &'a (dyn Fn() -> BoxFuture<'static, Result<Arc<dyn ImapWatchConnection>, String>> + Send + Sync),
    pub changed: Arc<dyn Fn() + Send + Sync>,
    pub abort: Abort,
    pub base_backoff_ms: u64,
    pub max_backoff_ms: u64,
    /// A connection that lived at least this long resets the wait.
    pub stable_ms: i64,
    pub poll_ms: u64,
    pub on_error: &'a (dyn Fn(&str) + Send + Sync),
}

async fn session(options: &ImapWatch<'_>, slot: &mut Option<Arc<dyn ImapWatchConnection>>) -> Result<(), String> {
    let connection = (options.connect)().await?;
    *slot = Some(connection.clone());
    // Listened to before the folder opens: the server may announce a new mail
    // right behind the answer, and a callback set afterwards would miss it.
    let changed = options.changed.clone();
    connection.on_exists(Box::new(move || changed()));
    connection.open().await?;
    let mut ended = connection.closed();
    if connection.supports_idle() {
        tokio::select! {
            () = &mut ended => {}
            () = options.abort.wait() => {}
        }
        return Ok(());
    }
    while !options.abort.aborted() {
        tokio::select! {
            () = &mut ended => break,
            () = options.abort.sleep(options.poll_ms) => {}
        }
        if !options.abort.aborted() {
            connection.noop().await?;
        }
    }
    Ok(())
}

/// Reopens a dropped connection with a doubling wait, capped.
pub async fn run_imap_watch(options: ImapWatch<'_>) {
    let mut wait = options.base_backoff_ms;
    while !options.abort.aborted() {
        let started = tokio::time::Instant::now();
        let mut connection = None;
        if let Err(error) = session(&options, &mut connection).await {
            (options.on_error)(&error);
        }
        if let Some(connection) = connection {
            connection.close().await;
        }
        if options.abort.aborted() {
            break;
        }
        wait = if started.elapsed().as_millis() as i64 >= options.stable_ms { options.base_backoff_ms } else { (wait * 2).min(options.max_backoff_ms) };
        options.abort.sleep(wait).await;
    }
}

// ---- the real connection ---------------------------------------------------

#[derive(Clone)]
pub struct ImapWatchTarget {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub pass: String,
    pub folder: String,
}

pub trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}

/// Opens the transport to a server: TLS in production, a fake one in the tests.
pub type Dial = Arc<dyn Fn(String, u16) -> BoxFuture<'static, Result<Box<dyn Stream>, String>> + Send + Sync>;

/// TLS against the system's roots.
pub fn tls_dial() -> Dial {
    Arc::new(|host, port| {
        Box::pin(async move {
            use tokio_rustls::rustls;
            let mut roots = rustls::RootCertStore::empty();
            for certificate in rustls_native_certs::load_native_certs().certs {
                let _ = roots.add(certificate);
            }
            #[allow(deprecated)]
            let provider = Arc::new(rustls::crypto::ring::default_provider());
            let config = rustls::ClientConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .map_err(|e| e.to_string())?
                .with_root_certificates(roots)
                .with_no_client_auth();
            let name = rustls::pki_types::ServerName::try_from(host.clone()).map_err(|e| e.to_string())?;
            let tcp = tokio::net::TcpStream::connect((host.as_str(), port)).await.map_err(|e| e.to_string())?;
            let stream = tokio_rustls::TlsConnector::from(Arc::new(config)).connect(name, tcp).await.map_err(|e| e.to_string())?;
            Ok(Box::new(stream) as Box<dyn Stream>)
        })
    })
}

type Lines = tokio::io::Lines<BufReader<tokio::io::ReadHalf<Box<dyn Stream>>>>;
type Writer = tokio::io::WriteHalf<Box<dyn Stream>>;

enum Command {
    Open(oneshot::Sender<Result<(), String>>),
    Noop(oneshot::Sender<Result<(), String>>),
    Close(oneshot::Sender<()>),
}

#[derive(Default)]
struct Bell {
    ring: Mutex<Option<OnExists>>,
}

struct Io {
    lines: Lines,
    writer: Writer,
    tag: u32,
    exists: Option<u64>,
    /// Off until the folder is open: the count EXAMINE reports is not news.
    armed: bool,
    bell: Arc<Bell>,
}

/// A quoted string; a value that would end the command line is refused.
fn quoted(value: &str) -> Result<String, String> {
    if value.contains(['\r', '\n', '\0']) {
        return Err("a value holds a line break".into());
    }
    Ok(format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\"")))
}

/// Modified UTF-7 (RFC 3501, 5.1.3) of a folder name.
pub fn folder_name(name: &str) -> String {
    use base64::Engine;
    fn flush(run: &mut Vec<u8>, out: &mut String) {
        if !run.is_empty() {
            let coded = base64::engine::general_purpose::STANDARD_NO_PAD.encode(&run);
            out.push('&');
            out.push_str(&coded.replace('/', ","));
            out.push('-');
            run.clear();
        }
    }
    let (mut out, mut run) = (String::new(), Vec::new());
    for c in name.chars() {
        if (' '..='~').contains(&c) {
            flush(&mut run, &mut out);
            out.push(c);
            if c == '&' {
                out.push('-');
            }
        } else {
            let mut units = [0u16; 2];
            for unit in c.encode_utf16(&mut units) {
                run.extend_from_slice(&unit.to_be_bytes());
            }
        }
    }
    flush(&mut run, &mut out);
    out
}

impl Io {
    async fn line(&mut self) -> Result<String, String> {
        match self.lines.next_line().await {
            Ok(Some(line)) => Ok(line),
            Ok(None) => Err("the server closed the connection".into()),
            Err(e) => Err(e.to_string()),
        }
    }

    async fn send(&mut self, text: &str) -> Result<(), String> {
        self.writer.write_all(format!("{text}\r\n").as_bytes()).await.map_err(|e| e.to_string())?;
        self.writer.flush().await.map_err(|e| e.to_string())
    }

    fn untagged(&mut self, line: &str) {
        let count = line.strip_prefix("* ").and_then(|l| l.split_once(' ')).filter(|(_, word)| word.eq_ignore_ascii_case("EXISTS")).and_then(|(n, _)| n.parse::<u64>().ok());
        let Some(count) = count else { return };
        if self.exists.replace(count) != Some(count) && self.armed {
            if let Some(ring) = self.bell.ring.lock().unwrap_or_else(|p| p.into_inner()).as_ref() {
                ring();
            }
        }
    }

    /// Reads up to the tagged answer; returns the untagged lines.
    async fn answer(&mut self, tag: &str) -> Result<Vec<String>, String> {
        let mut seen = Vec::new();
        loop {
            let line = self.line().await?;
            if let Some(rest) = line.strip_prefix(tag).and_then(|r| r.strip_prefix(' ')) {
                return if rest.get(..2).is_some_and(|w| w.eq_ignore_ascii_case("OK")) { Ok(seen) } else { Err(format!("the server refused: {rest}")) };
            }
            self.untagged(&line);
            seen.push(line);
        }
    }

    fn next_tag(&mut self) -> String {
        self.tag += 1;
        format!("A{}", self.tag)
    }

    async fn command(&mut self, text: &str) -> Result<Vec<String>, String> {
        let tag = self.next_tag();
        let exchange = async {
            self.send(&format!("{tag} {text}")).await?;
            self.answer(&tag).await
        };
        tokio::time::timeout(COMMAND_TIMEOUT, exchange).await.map_err(|_| "the server did not answer".to_string())?
    }
}

/// Serves the commands of one connection, idling in between once the folder is open.
async fn serve(mut io: Io, folder: String, idle: bool, mut commands: mpsc::Receiver<Command>, ended: watch::Sender<bool>) {
    let mut open = false;
    let outcome: Result<(), String> = async {
        loop {
            let command = if open && idle {
                let tag = io.next_tag();
                io.send(&format!("{tag} IDLE")).await?;
                let renew = tokio::time::sleep(Duration::from_millis(IMAP_IDLE_RENEW_MS));
                tokio::pin!(renew);
                let command = loop {
                    tokio::select! {
                        () = &mut renew => break None,
                        command = commands.recv() => break Some(command),
                        line = io.lines.next_line() => match line {
                            Ok(Some(line)) if line.starts_with(&tag) => return Err("the server refused IDLE".into()),
                            Ok(Some(line)) => io.untagged(&line),
                            _ => return Err("the server closed the connection".into()),
                        },
                    }
                };
                io.send("DONE").await?;
                tokio::time::timeout(COMMAND_TIMEOUT, io.answer(&tag)).await.map_err(|_| "the server did not answer".to_string())??;
                match command {
                    None => continue,
                    Some(command) => command,
                }
            } else {
                tokio::select! {
                    command = commands.recv() => command,
                    line = io.lines.next_line() => match line {
                        Ok(Some(line)) => { io.untagged(&line); continue }
                        _ => return Err("the server closed the connection".into()),
                    },
                }
            };
            match command {
                Some(Command::Open(done)) => {
                    let answer = io.command(&format!("EXAMINE {}", quoted(&folder_name(&folder))?)).await;
                    open = answer.is_ok();
                    io.armed = open;
                    let _ = done.send(answer.map(|_| ()));
                }
                Some(Command::Noop(done)) => {
                    let _ = done.send(io.command("NOOP").await.map(|_| ()));
                }
                Some(Command::Close(done)) => {
                    let _ = io.command("LOGOUT").await;
                    let _ = done.send(());
                    return Ok(());
                }
                None => return Ok(()),
            }
        }
    }
    .await;
    let _ = outcome;
    ended.send_replace(true);
}

struct Connection {
    idle: bool,
    commands: mpsc::Sender<Command>,
    ended: watch::Receiver<bool>,
    bell: Arc<Bell>,
}

impl Connection {
    async fn ask(&self, make: fn(oneshot::Sender<Result<(), String>>) -> Command) -> Result<(), String> {
        let (done, answer) = oneshot::channel();
        let gone = || "the connection is closed".to_string();
        self.commands.send(make(done)).await.map_err(|_| gone())?;
        answer.await.map_err(|_| gone())?
    }
}

impl ImapWatchConnection for Connection {
    fn supports_idle(&self) -> bool {
        self.idle
    }
    fn open(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(self.ask(Command::Open))
    }
    fn on_exists(&self, callback: OnExists) {
        *self.bell.ring.lock().unwrap_or_else(|p| p.into_inner()) = Some(callback);
    }
    fn closed(&self) -> BoxFuture<'static, ()> {
        let mut ended = self.ended.clone();
        Box::pin(async move {
            let _ = ended.wait_for(|v| *v).await;
        })
    }
    fn noop(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(self.ask(Command::Noop))
    }
    fn close(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            let (done, answer) = oneshot::channel();
            if self.commands.send(Command::Close(done)).await.is_ok() {
                let _ = answer.await;
            }
        })
    }
}

/// Connects and logs in.
pub async fn connect_imap(target: ImapWatchTarget, dial: Dial) -> Result<Arc<dyn ImapWatchConnection>, String> {
    let handshake = async {
        let stream = dial(target.host.clone(), target.port).await?;
        let (read, writer) = tokio::io::split(stream);
        let lines = BufReader::new(read).lines();
        let bell = Arc::new(Bell::default());
        let mut io = Io { lines, writer, tag: 0, exists: None, armed: false, bell: bell.clone() };
        let greeting = io.line().await?;
        if !greeting.starts_with("* OK") && !greeting.starts_with("* PREAUTH") {
            return Err(format!("unexpected greeting: {greeting}"));
        }
        if !greeting.starts_with("* PREAUTH") {
            let login = format!("LOGIN {} {}", quoted(&target.user)?, quoted(&target.pass)?);
            io.command(&login).await.map_err(|_| "the login was refused".to_string())?;
        }
        let capabilities = io.command("CAPABILITY").await?;
        let idle = capabilities.iter().any(|l| l.starts_with("* CAPABILITY") && l.split_whitespace().any(|w| w.eq_ignore_ascii_case("IDLE")));
        Ok((io, idle, bell))
    };
    let (io, idle, bell) = tokio::time::timeout(CONNECT_TIMEOUT, handshake).await.map_err(|_| "the connection timed out".to_string())??;
    let (commands, inbox) = mpsc::channel(4);
    let (ended_tx, ended) = watch::channel(false);
    tokio::spawn(serve(io, target.folder.clone(), idle, inbox, ended_tx));
    Ok(Arc::new(Connection { idle, commands, ended, bell }))
}

