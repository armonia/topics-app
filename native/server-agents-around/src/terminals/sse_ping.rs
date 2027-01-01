//! `server/lib/sse-ping.ts`: keeps an SSE response open through a long silence
//! (`: ping`) and pushes out the last frames before one (`: nudge`).

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::runtime::Handle;
use tokio::task::JoinHandle;

/// Well under the 255 s idle timeout, and under a proxy's.
pub const SSE_PING_MS: u64 = 20_000;
pub const PING: &[u8] = b": ping\n\n";
pub const NUDGE: &[u8] = b": nudge\n\n";
/// When the nudges go out, in ms after the last write.
pub const SSE_NUDGE_DELAYS_MS: [u64; 14] = [40, 80, 120, 160, 200, 240, 280, 320, 360, 400, 600, 1_000, 2_000, 4_000];

/// A running ping: dropping it stops it.
pub struct SsePing(JoinHandle<()>);

impl SsePing {
    pub fn stop(&self) {
        self.0.abort();
    }
}

impl Drop for SsePing {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Writes a ping every `interval_ms` while `alive` answers true. Needs a tokio runtime.
pub fn start_sse_ping(mut write: impl FnMut(&[u8]) + Send + 'static, alive: impl Fn() -> bool + Send + 'static, interval_ms: Option<u64>) -> SsePing {
    let every = Duration::from_millis(interval_ms.unwrap_or(SSE_PING_MS).max(1));
    SsePing(tokio::spawn(async move {
        loop {
            tokio::time::sleep(every).await;
            if !alive() {
                return;
            }
            write(PING);
        }
    }))
}

type Write = Arc<Mutex<dyn FnMut(&[u8]) + Send>>;

/// Pushes out the last frames before a silence. WebKit (bug 322545, Safari and the
/// webview of the Mac app) keeps the tail of a burst until later bytes arrive while
/// the page is reading: without a comment line behind it, the window that sent the
/// message sees the end of a tool and the answer only at the next ping, 20 s later.
/// Several, because a page still busy strands the first one with the burst.
pub struct SseNudge {
    runtime: Handle,
    write: Write,
    alive: Arc<dyn Fn() -> bool + Send + Sync>,
    delays: Arc<[u64]>,
    timer: Option<JoinHandle<()>>,
}

impl SseNudge {
    /// Needs a tokio runtime; `touch` may then come from any thread.
    pub fn new(write: impl FnMut(&[u8]) + Send + 'static, alive: impl Fn() -> bool + Send + Sync + 'static, delays_ms: Option<&[u64]>) -> SseNudge {
        SseNudge { runtime: Handle::current(), write: Arc::new(Mutex::new(write)), alive: Arc::new(alive), delays: delays_ms.unwrap_or(&SSE_NUDGE_DELAYS_MS).into(), timer: None }
    }

    /// Call after every write: the nudges go out only while the stream stays quiet.
    pub fn touch(&mut self) {
        self.stop();
        let (write, alive, delays) = (self.write.clone(), self.alive.clone(), self.delays.clone());
        self.timer = Some(self.runtime.spawn(async move {
            let mut elapsed = 0;
            for &at in delays.iter() {
                tokio::time::sleep(Duration::from_millis(at.saturating_sub(elapsed))).await;
                if !alive() {
                    return;
                }
                if let Ok(mut write) = write.lock() {
                    (write)(NUDGE);
                }
                elapsed = at;
            }
        }));
    }

    pub fn stop(&mut self) {
        if let Some(timer) = self.timer.take() {
            timer.abort();
        }
    }
}

impl Drop for SseNudge {
    fn drop(&mut self) {
        self.stop();
    }
}

/// A chunk that is only comment lines says nothing about the turn.
pub fn is_sse_comment_only(chunk: Option<&[u8]>) -> bool {
    let Some(chunk) = chunk.filter(|c| !c.is_empty()) else { return false };
    // `TextDecoder` drops one leading BOM.
    let text = String::from_utf8_lossy(chunk.strip_prefix(b"\xef\xbb\xbf").unwrap_or(chunk));
    let mut lines = text.split('\n').filter(|l| !super::js::trim(l).is_empty()).peekable();
    lines.peek().is_some() && lines.all(|l| l.starts_with(':'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[test]
    fn comment_only() {
        assert!(is_sse_comment_only(Some(b": ping\n\n")));
        assert!(is_sse_comment_only(Some(NUDGE)));
        assert!(!is_sse_comment_only(Some(b"data: x\n\n")));
        assert!(!is_sse_comment_only(Some(b": ping\n\ndata: x\n\n")));
        assert!(!is_sse_comment_only(Some(b"\n\n")));
        assert!(!is_sse_comment_only(Some(b"")));
        assert!(!is_sse_comment_only(None));
    }

    fn sink() -> (Arc<Mutex<Vec<u8>>>, impl FnMut(&[u8]) + Send + 'static) {
        let out = Arc::new(Mutex::new(Vec::new()));
        let copy = out.clone();
        (out, move |chunk: &[u8]| copy.lock().unwrap().extend_from_slice(chunk))
    }

    async fn advance(ms: u64) {
        for _ in 0..ms / 10 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    #[tokio::test(start_paused = true)]
    async fn ping_until_not_alive() {
        let (out, write) = sink();
        let alive = Arc::new(AtomicBool::new(true));
        let flag = alive.clone();
        let _ping = start_sse_ping(write, move || flag.load(Ordering::SeqCst), None);
        advance(45_000).await;
        assert_eq!(out.lock().unwrap().len(), PING.len() * 2);
        alive.store(false, Ordering::SeqCst);
        advance(60_000).await;
        assert_eq!(out.lock().unwrap().len(), PING.len() * 2);
    }

    #[tokio::test(start_paused = true)]
    async fn nudges_after_the_last_write_only() {
        let (out, write) = sink();
        let mut nudge = SseNudge::new(write, || true, None);
        nudge.touch();
        advance(50).await;
        nudge.touch();
        advance(10_000).await;
        assert_eq!(out.lock().unwrap().len(), NUDGE.len() * 15);
        nudge.touch();
        nudge.stop();
        advance(10_000).await;
        assert_eq!(out.lock().unwrap().len(), NUDGE.len() * 15);
    }
}
