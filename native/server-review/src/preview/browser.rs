//! The browser that photographs the previews: one WebKit, shared by the captures
//! in flight and closed once idle. At rest it holds no process.
//!
//! Kanban spec: KANBAN-119.

use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use regex::Regex;
use tokio::sync::watch;
use url::Url;

use super::manager::lock;
use super::text::head;
use crate::ports::preview::{CaptureBrowser, CaptureEngine, CapturePage, HostError, HostResult};

/// 1440 x 760 stays inside the crop ratio of the card.
const PREVIEW_HEIGHT: u32 = 760;
/// What the app renders when no topic is selected.
const EMPTY_SHELL_TEXT: &str = "Welcome to Topics";

/// The launch failure of a machine that has the driver and not its browser.
static ENGINE_MISSING: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i-u:Executable doesn't exist|playwright install)").expect("a literal"));

type Log = Box<dyn Fn(&str, Option<&str>) + Send + Sync>;
type Launched<B> = HostResult<Arc<B>>;

pub struct PreviewBrowserOptions {
    /// WebKit is closed this long after the last capture ends.
    pub idle: Duration,
    /// Wait after the page loads, so that the first paint settles.
    pub settle: Duration,
    pub log: Log,
}

impl Default for PreviewBrowserOptions {
    fn default() -> Self {
        let log = |message: &str, error: Option<&str>| eprintln!("{message} {}", error.unwrap_or_default());
        Self { idle: Duration::from_secs(60), settle: Duration::from_millis(1500), log: Box::new(log) }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShotFormat {
    Png,
    /// Lossy on purpose: a capture 3440 pixels wide does not grow a repository
    /// for ever. 70 is the usual quality.
    Jpeg(u8),
}

struct State<B> {
    browser: Option<Arc<B>>,
    /// The launch in flight, shared by everybody who needs a browser.
    launching: Option<watch::Receiver<Option<Launched<B>>>>,
    in_flight: usize,
    /// Moves on whenever the pending idle close must not happen any more.
    idle_round: u64,
    engine_installed: bool,
    last_failure: Option<String>,
}

struct Inner<E: CaptureEngine> {
    engine: E,
    options: PreviewBrowserOptions,
    state: Mutex<State<E::Browser>>,
}

/// Cheap to clone: every clone is the same browser. Needs a tokio runtime.
pub struct PreviewBrowser<E: CaptureEngine>(Arc<Inner<E>>);

impl<E: CaptureEngine> Clone for PreviewBrowser<E> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

/// A capture in flight: the last one to end starts the idle clock.
struct InFlight<'a, E: CaptureEngine>(&'a PreviewBrowser<E>);

impl<E: CaptureEngine> Drop for InFlight<'_, E> {
    fn drop(&mut self) {
        let mut state = lock(&self.0 .0.state);
        state.in_flight -= 1;
        if state.in_flight > 0 {
            return;
        }
        state.idle_round += 1;
        let round = state.idle_round;
        let this = self.0.clone();
        tokio::spawn(async move {
            tokio::time::sleep(this.0.options.idle).await;
            let browser = {
                let mut state = lock(&this.0.state);
                if state.idle_round != round || state.in_flight > 0 {
                    return;
                }
                state.browser.take()
            };
            this.close_browser(browser).await;
        });
    }
}

impl<E: CaptureEngine> PreviewBrowser<E> {
    pub fn new(engine: E, options: PreviewBrowserOptions) -> Self {
        let state = State { browser: None, launching: None, in_flight: 0, idle_round: 0, engine_installed: false, last_failure: None };
        Self(Arc::new(Inner { engine, options, state: Mutex::new(state) }))
    }

    /// The viewport of `url`, `width` x 760, into `out_path`. Best effort: the
    /// reason of a "no" is in [`Self::last_failure`].
    pub async fn screenshot(&self, url: &str, out_path: &str, width: u32, format: ShotFormat) -> bool {
        let quality = match format {
            ShotFormat::Png => None,
            ShotFormat::Jpeg(quality) => Some(quality),
        };
        let shot = async {
            let Some(page) = self.open(url, width).await? else { return Ok(false) };
            page.run(async |page| page.screenshot(out_path, quality).await).await.map(|()| true)
        };
        let (done, failure) = match shot.await {
            Ok(true) => (true, None),
            Ok(false) => (false, Some("la pagina non si è aperta nel browser dell'anteprima".to_owned())),
            Err(HostError(error)) => {
                (self.0.options.log)("[preview] screenshot", Some(&error));
                // One line, and it goes on the card.
                (false, Some(head(error.split('\n').next().unwrap_or_default(), 300)))
            }
        };
        lock(&self.0.state).last_failure = failure;
        done
    }

    pub fn last_failure(&self) -> Option<String> {
        lock(&self.0.state).last_failure.clone()
    }

    /// The page is the app with no topic open. A page that cannot be read is not.
    pub async fn empty_app_shell(&self, url: &str) -> bool {
        let text = async {
            let Some(page) = self.open(url, 1440).await? else { return Ok(String::new()) };
            page.run(async |page| page.inner_text().await).await
        };
        let text: HostResult<String> = text.await;
        text.is_ok_and(|text| text.contains(EMPTY_SHELL_TEXT))
    }

    pub async fn close(&self) {
        let (browser, launching) = {
            let mut state = lock(&self.0.state);
            state.idle_round += 1;
            (state.browser.clone(), state.launching.clone())
        };
        let browser = match (browser, launching) {
            (Some(browser), _) => Some(browser),
            (None, Some(launching)) => launched(launching).await.ok(),
            (None, None) => None,
        };
        lock(&self.0.state).browser = None;
        self.close_browser(browser).await;
    }

    async fn close_browser(&self, browser: Option<Arc<E::Browser>>) {
        // One that disconnected by itself is already gone.
        if let Some(browser) = browser.filter(|browser| browser.is_connected()) {
            let _ = browser.close().await;
        }
    }

    async fn launch(&self) -> Launched<E::Browser> {
        let engine = &self.0.engine;
        engine.load().await?;
        let browser = match engine.launch().await {
            Ok(browser) => browser,
            Err(error) => {
                let first_time = !std::mem::replace(&mut lock(&self.0.state).engine_installed, true);
                if !ENGINE_MISSING.is_match(&error.0) || !first_time {
                    if first_time {
                        lock(&self.0.state).engine_installed = false;
                    }
                    return Err(error);
                }
                (self.0.options.log)("[preview] no capture browser on this machine: downloading WebKit once", None);
                let code = engine.install().await?;
                if code != 0 {
                    return Err(HostError(format!(
                        "the capture browser (WebKit) is missing on this machine and downloading it failed (exit {code})"
                    )));
                }
                engine.launch().await?
            }
        };
        let browser = Arc::new(browser);
        lock(&self.0.state).browser = Some(browser.clone());
        Ok(browser)
    }

    async fn ensure_browser(&self) -> Launched<E::Browser> {
        let launching = {
            let mut state = lock(&self.0.state);
            if let Some(browser) = state.browser.as_ref().filter(|browser| browser.is_connected()) {
                return Ok(browser.clone());
            }
            match &state.launching {
                Some(launching) => launching.clone(),
                None => {
                    let (done, launching) = watch::channel(None);
                    state.launching = Some(launching.clone());
                    let this = self.clone();
                    // In a task of its own: a caller that gives up must not take it down.
                    tokio::spawn(async move {
                        let outcome = this.launch().await;
                        lock(&this.0.state).launching = None;
                        done.send_replace(Some(outcome));
                    });
                    launching
                }
            }
        };
        launched(launching).await
    }

    /// `None`: not an http address.
    async fn open(&self, url: &str, width: u32) -> HostResult<Option<OpenPage<'_, E>>> {
        if !Url::parse(url).is_ok_and(|url| matches!(url.scheme(), "http" | "https")) {
            return Ok(None);
        }
        {
            let mut state = lock(&self.0.state);
            state.in_flight += 1;
            state.idle_round += 1;
        }
        let in_flight = InFlight(self);
        let context = self.ensure_browser().await?.new_context(width, PREVIEW_HEIGHT).await?;
        let page = OpenPage { context, settle: self.0.options.settle, url: url.to_owned(), _in_flight: in_flight };
        Ok(Some(page))
    }
}

async fn launched<B>(mut launching: watch::Receiver<Option<Launched<B>>>) -> Launched<B> {
    let outcome = match launching.wait_for(Option::is_some).await {
        Ok(outcome) => (*outcome).clone(),
        Err(_) => None,
    };
    outcome.unwrap_or_else(|| Err(HostError("the launch of the capture browser stopped".into())))
}

type PageOf<E> = <<E as CaptureEngine>::Browser as CaptureBrowser>::Page;

struct OpenPage<'a, E: CaptureEngine> {
    context: PageOf<E>,
    settle: Duration,
    url: String,
    _in_flight: InFlight<'a, E>,
}

impl<E: CaptureEngine> OpenPage<'_, E> {
    /// Loads the page, hands it to `capture`, and always closes the context.
    async fn run<T>(self, capture: impl AsyncFnOnce(&PageOf<E>) -> HostResult<T>) -> HostResult<T> {
        let captured = async {
            self.context.open_page().await?;
            self.context.goto(&self.url, 30_000).await?;
            tokio::time::sleep(self.settle).await;
            capture(&self.context).await
        };
        let captured = captured.await;
        let _ = self.context.close().await;
        captured
    }
}
