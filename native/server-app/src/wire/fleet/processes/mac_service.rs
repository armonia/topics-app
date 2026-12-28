//! The server's end of the Mac administrator service (`services/admin-mac`).
//!
//! The service answers one caller, the Topics server, told by its code
//! signature. So the server connects itself, and no process it starts holds the
//! connection: the run's own process is a `cat` fed with what the service sends,
//! which ends with the service's exit code. The wire is in `request.swift`.
//!
//! From a phone the service shows no window: it gives a nonce, the person signs
//! it with the command and their passkey, and the signature goes back down the
//! same connection. The service verifies it; the server only carries it.

use std::io::{PipeReader, PipeWriter, Read, Write};
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::host::guard;

/// How the service says nobody confirmed.
pub(crate) const REFUSED_EXIT: i64 = 77;
const CHALLENGE: usize = 16;
const FRAME_MAX: usize = 1 << 16;
const SOCKET: &str = "/var/run/topics-admin.sock";
/// How long a confirmation from a phone is taken, as the service has it.
const CONFIRM_FOR: Duration = Duration::from_secs(60);

/// The socket of the installed service. A debug build also takes the stand-in of
/// the tests.
pub(super) fn socket() -> Option<PathBuf> {
    if cfg!(debug_assertions) {
        if let Some(fake) = std::env::var_os("TOPICS_ADMIN_BENCH") {
            return Some(PathBuf::from(fake));
        }
    }
    use std::os::unix::fs::MetadataExt;
    let installed = std::fs::metadata("/usr/local/libexec/topics-admin").is_ok_and(|m| m.is_file() && m.uid() == 0 && m.mode() & 0o022 == 0);
    (cfg!(target_os = "macos") && installed).then(|| PathBuf::from(SOCKET))
}

/// Shorter in the tests of the expiry.
fn confirm_for() -> Duration {
    let set = cfg!(debug_assertions).then(|| std::env::var("TOPICS_ADMIN_CONFIRM_MS").ok()?.parse().ok()).flatten();
    set.map_or(CONFIRM_FOR, Duration::from_millis)
}

/// Who asks the person: a window on the Mac, or the passkey of their phone.
#[derive(Clone, Copy)]
pub(super) enum Way {
    Window,
    Phone,
}

fn quoted(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

/// A run about to start: connected, not yet asked.
pub(super) struct Call {
    service: Option<UnixStream>,
    output: PipeWriter,
    code: PathBuf,
    request: Vec<u8>,
}

/// What the run is started with, and the call to make once it runs.
pub(super) fn call(socket: &Path, code: PathBuf, way: Way, cwd: &str, command: &str) -> Option<(String, PipeReader, Call)> {
    let (input, output) = std::io::pipe().ok()?;
    let runs = format!("cat; exit \"$(cat {} 2>/dev/null || echo 1)\"", quoted(&code.to_string_lossy()));
    let mode = match way {
        Way::Window => "window",
        Way::Phone => "phone",
    };
    let request = [mode, "\0", cwd, "\0", command, "\0"].concat().into_bytes();
    Some((runs, input, Call { service: UnixStream::connect(socket).ok(), output, code, request }))
}

/// The call of a run that is going. Closing it ends what the service runs.
pub(super) struct Open {
    service: Option<UnixStream>,
    code: PathBuf,
    approved: Arc<AtomicBool>,
    over: Arc<AtomicBool>,
    /// The person said no from the phone.
    refused: Arc<AtomicBool>,
    offer: Arc<Mutex<Offer>>,
}

/// The one confirmation a phone may give on this connection.
#[derive(Default)]
enum Offer {
    #[default]
    None,
    Waiting { nonce: String, at: Instant },
    Spent,
}

/// Why a confirmation from the phone is not taken.
#[derive(Debug, PartialEq)]
pub(super) enum Stale {
    Used,
    Expired,
}

impl Open {
    /// The nonce a phone is asked to sign, and how long it still counts.
    pub fn offer(&self) -> Option<(String, Duration)> {
        match &*guard(&self.offer) {
            Offer::Waiting { nonce, at } => confirm_for().checked_sub(at.elapsed()).map(|left| (nonce.clone(), left)),
            _ => None,
        }
    }

    /// Hands the signature to the service, once. `verified` judges it first: a
    /// wrong one spends nothing.
    pub fn confirm(&self, nonce: &str, texts: &[&str], verified: impl FnOnce() -> bool) -> Result<bool, Stale> {
        let mut offer = guard(&self.offer);
        match &*offer {
            Offer::Waiting { nonce: asked, at } if asked == nonce => {
                if at.elapsed() >= confirm_for() {
                    return Err(Stale::Expired);
                }
            }
            _ => return Err(Stale::Used),
        }
        if !verified() {
            return Ok(false);
        }
        *offer = Offer::Spent;
        let request: String = texts.iter().flat_map(|t| [*t, "\0"]).collect();
        let sent = self.service.as_ref().is_some_and(|mut s| s.write_all(request.as_bytes()).is_ok());
        sent.then_some(true).ok_or(Stale::Expired)
    }

    /// The person said no: the call ends and the run is recorded as refused.
    pub fn refuse(&self) {
        self.refused.store(true, Ordering::SeqCst);
        *guard(&self.offer) = Offer::Spent;
        if let Some(service) = &self.service {
            let _ = service.shutdown(Shutdown::Both);
        }
    }

    /// Has the person confirmed?
    pub fn approved(&self) -> bool {
        self.approved.load(Ordering::SeqCst)
    }

    pub fn close(self) {
        self.over.store(true, Ordering::SeqCst);
        if let Some(service) = &self.service {
            let _ = service.shutdown(Shutdown::Both);
        }
        let _ = std::fs::remove_file(&self.code);
    }
}

impl Call {
    /// Asks the service, on a thread of its own. `offered` runs when there is a
    /// nonce for the phone to sign; `answered` once, when the question is over:
    /// true when the person confirmed.
    pub fn open(self, offered: impl Fn() + Send + 'static, answered: impl FnOnce(bool) + Send + 'static) -> Open {
        let Call { service, mut output, code, request } = self;
        let (approved, over, refused) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)));
        let offer = Arc::new(Mutex::new(Offer::None));
        let open = Open { service: service.as_ref().and_then(|s| s.try_clone().ok()), code: code.clone(), approved: approved.clone(), over: over.clone(), refused: refused.clone(), offer: offer.clone() };
        std::thread::spawn(move || {
            let mut answered = Some(answered);
            let mut answer = |yes: bool| {
                if let Some(tell) = answered.take() {
                    approved.store(yes, Ordering::SeqCst);
                    tell(yes);
                }
            };
            let mut nonce = |bytes: &[u8]| {
                *guard(&offer) = Offer::Waiting { nonce: bytes.iter().map(|b| format!("{b:02x}")).collect(), at: Instant::now() };
                offered();
            };
            let exit = match service {
                Some(mut service) => relay(&mut service, &request, &mut output, &mut nonce, &mut answer),
                None => {
                    let _ = output.write_all(b"the administrator service does not answer\n");
                    REFUSED_EXIT
                }
            };
            let exit = if refused.load(Ordering::SeqCst) {
                let _ = output.write_all(b"Cancelled: nothing ran.\n");
                REFUSED_EXIT
            } else {
                exit
            };
            answer(false);
            // Written before the pipe closes: the run reads it once `cat` ends.
            let _ = std::fs::write(&code, exit.to_string());
            if over.load(Ordering::SeqCst) {
                let _ = std::fs::remove_file(&code);
            }
        });
        open
    }
}

fn frame(service: &mut UnixStream) -> Option<(u8, Vec<u8>)> {
    let mut header = [0u8; 5];
    service.read_exact(&mut header).ok()?;
    let length = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
    let mut data = vec![0; (length <= FRAME_MAX).then_some(length)?];
    service.read_exact(&mut data).ok()?;
    Some((header[0], data))
}

/// Answers the challenge with the request, then hands on what comes back.
fn relay(service: &mut UnixStream, request: &[u8], output: &mut PipeWriter, offered: &mut impl FnMut(&[u8]), answer: &mut impl FnMut(bool)) -> i64 {
    let Some((b'C', mut asked)) = frame(service).filter(|(_, data)| data.len() == CHALLENGE) else { return 1 };
    asked.extend_from_slice(request);
    if service.write_all(&asked).is_err() {
        return 1;
    }
    while let Some((kind, data)) = frame(service) {
        match kind {
            b'N' if data.len() == CHALLENGE => offered(&data),
            b'A' => answer(true),
            b'R' => return REFUSED_EXIT,
            // The run was stopped: its end of the pipe is gone.
            b'O' if output.write_all(&data).is_err() => break,
            b'X' => return String::from_utf8_lossy(&data).parse().unwrap_or(1),
            _ => {}
        }
    }
    1
}
