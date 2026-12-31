//! The server outlives whoever reads its log (RUSTSRV-32).
//!
//! `println!` panics when the pipe it writes to has lost its reader, and a panic in a
//! request closes the connection with no answer: once the installed app crashed, or a
//! test runner ended, the server stayed up and answered nobody. So a server that logs
//! into a pipe writes to one of its own, whose reader is a thread that never leaves: it
//! passes the lines on for as long as somebody takes them and drops them after. A log
//! that goes to a file or a terminal is left alone.

#[cfg(unix)]
pub use unix::outlive_the_reader;

/// Windows still logs straight into the pipe it was given.
#[cfg(not(unix))]
pub fn outlive_the_reader() {}

#[cfg(unix)]
mod unix {
    use std::fs::File;
    use std::io::{Error, PipeReader, Read, Result, Write};
    use std::os::fd::{AsRawFd, FromRawFd, RawFd};
    use std::sync::atomic::{AtomicI32, AtomicUsize, Ordering};
    use std::time::Duration;

    const OUTPUTS: [RawFd; 2] = [libc::STDOUT_FILENO, libc::STDERR_FILENO];
    /// The pipes the threads read, for the last lines at the exit.
    static READING: [AtomicI32; 2] = [AtomicI32::new(-1), AtomicI32::new(-1)];
    /// Threads holding lines they have read and not passed on yet.
    static HOLDING: AtomicUsize = AtomicUsize::new(0);

    /// Before anything is written: it moves the standard outputs.
    pub fn outlive_the_reader() {
        for (slot, output) in OUTPUTS.into_iter().enumerate() {
            if is_pipe(output) {
                if let Err(error) = relay(slot, output) {
                    eprintln!("[log] output {output} still ends with its reader: {error}");
                }
            }
        }
        // SAFETY: a plain function, and it touches nothing that is gone at the exit.
        unsafe { libc::atexit(last_lines) };
    }

    /// A socket too: Node gives its children a pair of them.
    fn is_pipe(fd: RawFd) -> bool {
        // SAFETY: `fstat` fills the struct it is given, read only when it succeeds.
        unsafe {
            let mut stat: libc::stat = std::mem::zeroed();
            libc::fstat(fd, &mut stat) == 0 && matches!(stat.st_mode & libc::S_IFMT, libc::S_IFIFO | libc::S_IFSOCK)
        }
    }

    fn relay(slot: usize, output: RawFd) -> Result<()> {
        // SAFETY: a new descriptor nobody else owns, closed in the programs the server starts.
        let given = unsafe {
            let fd = libc::fcntl(output, libc::F_DUPFD_CLOEXEC, 3);
            if fd < 0 {
                return Err(Error::last_os_error());
            }
            File::from_raw_fd(fd)
        };
        let (reader, writer) = std::io::pipe()?;
        READING[slot].store(reader.as_raw_fd(), Ordering::SeqCst);
        std::thread::Builder::new().name("log-relay".into()).spawn(move || pass_on(reader, given))?;
        // SAFETY: both descriptors are open.
        if unsafe { libc::dup2(writer.as_raw_fd(), output) } < 0 {
            return Err(Error::last_os_error());
        }
        Ok(())
    }

    fn pass_on(mut from: PipeReader, mut to: File) {
        let mut taken = true;
        let mut lines = [0_u8; 16 * 1024];
        loop {
            wait_for_lines(from.as_raw_fd());
            // Before the read empties the pipe: `last_lines` looks at the pipe first.
            HOLDING.fetch_add(1, Ordering::SeqCst);
            let read = from.read(&mut lines);
            if let Ok(n) = read {
                taken = taken && to.write_all(&lines[..n]).is_ok();
            }
            HOLDING.fetch_sub(1, Ordering::SeqCst);
            match read {
                Ok(0) => return,
                Err(error) if error.kind() != std::io::ErrorKind::Interrupted => return,
                _ => {}
            }
        }
    }

    fn wait_for_lines(fd: RawFd) {
        let mut asked = libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
        // SAFETY: one entry, alive for the call. Woken early, the read waits in its place.
        unsafe { libc::poll(&mut asked, 1, -1) };
    }

    /// What was written just before the exit is the line that says why.
    extern "C" fn last_lines() {
        for _ in 0..100 {
            let waiting = READING.iter().any(|fd| {
                let mut left: libc::c_int = 0;
                // SAFETY: asks how much is left to read, and changes nothing. A slot never used answers an error.
                unsafe { libc::ioctl(fd.load(Ordering::SeqCst), libc::FIONREAD, &mut left) == 0 && left > 0 }
            });
            if !waiting && HOLDING.load(Ordering::SeqCst) == 0 {
                return;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}
