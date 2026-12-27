//! The server's end of the Mac administrator service (`services/admin-mac`).
//!
//! The service answers one caller, the Topics server, told by its code
//! signature. So the server connects itself, and no process it starts holds the
//! connection: the run's own process is a `cat` fed with what the service sends,
//! which ends with the service's exit code. The wire is in `request.swift`.

use std::io::{PipeReader, PipeWriter, Read, Write};
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// How the service says nobody confirmed.
pub(crate) const REFUSED_EXIT: i64 = 77;
const CHALLENGE: usize = 16;
const FRAME_MAX: usize = 1 << 16;
const SOCKET: &str = "/var/run/topics-admin.sock";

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
pub(super) fn call(socket: &Path, code: PathBuf, cwd: &str, command: &str) -> Option<(String, PipeReader, Call)> {
    let (input, output) = std::io::pipe().ok()?;
    let runs = format!("cat; exit \"$(cat {} 2>/dev/null || echo 1)\"", quoted(&code.to_string_lossy()));
    let request = [cwd.as_bytes(), b"\0", command.as_bytes(), b"\0"].concat();
    Some((runs, input, Call { service: UnixStream::connect(socket).ok(), output, code, request }))
}

/// The call of a run that is going. Closing it ends what the service runs.
pub(super) struct Open {
    service: Option<UnixStream>,
    code: PathBuf,
    approved: Arc<AtomicBool>,
    over: Arc<AtomicBool>,
}

impl Open {
    /// Has the person confirmed on the Mac?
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
    /// Asks the service, on a thread of its own. `answered` runs once, when the
    /// question leaves the Mac's screen: true when the person confirmed.
    pub fn open(self, answered: impl FnOnce(bool) + Send + 'static) -> Open {
        let Call { service, mut output, code, request } = self;
        let (approved, over) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)));
        let open = Open { service: service.as_ref().and_then(|s| s.try_clone().ok()), code: code.clone(), approved: approved.clone(), over: over.clone() };
        std::thread::spawn(move || {
            let mut answered = Some(answered);
            let mut answer = |yes: bool| {
                if let Some(tell) = answered.take() {
                    approved.store(yes, Ordering::SeqCst);
                    tell(yes);
                }
            };
            let exit = match service {
                Some(mut service) => relay(&mut service, &request, &mut output, &mut answer),
                None => {
                    let _ = output.write_all(b"the administrator service does not answer\n");
                    REFUSED_EXIT
                }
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
fn relay(service: &mut UnixStream, request: &[u8], output: &mut PipeWriter, answer: &mut impl FnMut(bool)) -> i64 {
    let Some((b'C', mut asked)) = frame(service).filter(|(_, data)| data.len() == CHALLENGE) else { return 1 };
    asked.extend_from_slice(request);
    if service.write_all(&asked).is_err() {
        return 1;
    }
    while let Some((kind, data)) = frame(service) {
        match kind {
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
