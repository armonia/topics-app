//! The engine on a real Chromium: what the parity harness does not reach.
//! Skipped, and said so, where no Chromium can be found.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use topics_server_browser::*;

const PAGE: &str = "<!doctype html><title>T</title><body style='margin:0'><div id=b style='width:50px;height:50px;background:red'></div>\
<a id=d href='/file' download='rep ort.txt'>get</a>\
<script>localStorage.setItem('k','v');document.cookie='c=1; max-age=3600';setInterval(()=>{b.style.marginLeft=(Date.now()%300)+'px'},16)</script>";

async fn serve() -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let (kind, extra, body) = if String::from_utf8_lossy(&buf[..n]).starts_with("GET /file") {
                    ("text/plain", "Content-Disposition: attachment; filename=\"rep ort.txt\"\r\n", "hello")
                } else {
                    ("text/html", "Content-Security-Policy: script-src 'unsafe-inline'\r\n", PAGE)
                };
                let answer = format!("HTTP/1.1 200 OK\r\nContent-Type: {kind}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                let _ = socket.write_all(answer.as_bytes()).await;
            });
        }
    });
    url
}

struct Setup {
    dir: PathBuf,
    seen: Arc<Mutex<Vec<Value>>>,
}

impl Setup {
    fn new(name: &str) -> Option<Self> {
        if launch::chromium_path(None).is_err() {
            eprintln!("SKIPPED {name}: no Chromium on this machine");
            return None;
        }
        let dir = std::env::temp_dir().join(format!("topics-engine-test-{}-{name}", std::process::id()));
        Some(Self { dir, seen: Arc::default() })
    }

    fn engine(&self, tune: impl FnOnce(&mut EngineConfig)) -> Arc<ChromiumEngine> {
        let mut cfg = EngineConfig::new(self.dir.join("data"), self.dir.join("app"));
        cfg.cdp_port = 0;
        tune(&mut cfg);
        let seen = self.seen.clone();
        ChromiumEngine::new(cfg, EngineHooks { broadcast: Arc::new(move |_, v| seen.lock().unwrap().push(v)), ..EngineHooks::default() })
    }

    async fn event(&self, matches: impl Fn(&Value) -> bool) -> Option<Value> {
        self.event_within(Duration::from_secs(5), matches).await
    }

    async fn event_within(&self, limit: Duration, matches: impl Fn(&Value) -> bool) -> Option<Value> {
        let deadline = tokio::time::Instant::now() + limit;
        while tokio::time::Instant::now() < deadline {
            if let Some(v) = self.seen.lock().unwrap().iter().find(|v| matches(v)) {
                return Some(v.clone());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        None
    }
}

impl Drop for Setup {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// One browser at a time: the leftover check counts every process of this run.
/// nextest gives each test a process of its own, so there `.config/nextest.toml` says the same.
static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Processes carrying the mark of this test run.
fn marked_processes() -> usize {
    let mark = sweep::mark_arg(sweep::Role::Agent, std::process::id());
    sweep::ps_snapshot().map_or(0, |ps| ps.lines().filter(|l| l.contains(&mark)).count())
}

/// @covers SITEDATA-02
#[tokio::test(flavor = "multi_thread")]
// Quarantine until 31/01/2027: on GitHub's Intel Mac Chrome never ends the download (80 s, and its cookie store does not
// answer either), run 52922187471. It is the only red of 3061 there; Linux, Windows and the Apple Mac still run it.
#[cfg_attr(all(target_os = "macos", target_arch = "x86_64"), ignore = "quarantine until 2027-01-31: the Intel runner never ends the download")]
async fn viewers_downloads_mirror_and_state() {
    let _one = ONE.lock().await;
    let Some(t) = Setup::new("full") else { return };
    let url = serve().await;
    let engine = t.engine(|_| {});
    let nav = engine.navigate("a", &url, None).await.unwrap();
    assert_eq!((nav.title.as_str(), nav.error), ("T", None));
    assert!(t.event(|v| v["phase"] == "loading").await.is_some());
    assert!(t.event(|v| v["phase"] == "response" && v["canGoBack"] == true).await.is_some());

    // Two viewers share one cast; a resize restarts it at the new size.
    let mut one = engine.start_screencast("a", ScreencastOptions::default()).await.unwrap();
    let mut two = engine.start_screencast("a", ScreencastOptions::default()).await.unwrap();
    for cast in [&mut one, &mut two] {
        let frame = tokio::time::timeout(Duration::from_secs(5), cast.frames.recv()).await.unwrap().unwrap();
        assert_eq!(frame.metadata.device_width, Some(1280.0));
    }
    engine.stop_screencast("a", Some(one.viewer)).await;
    engine.resize("a", Viewport { width: 640, height: 480 }, Some(2.0)).await.unwrap();
    let resized = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(frame) = two.frames.recv().await {
            if frame.metadata.device_width == Some(640.0) {
                return true;
            }
        }
        false
    })
    .await;
    assert_eq!(resized, Ok(true));
    engine.stop_screencast("a", None).await;

    // A download lands in the media folder and the viewers get its link.
    engine.click_selector("a", "#d", None).await.unwrap();
    // The Intel Mac of the CI takes over ten times as long on this test as a Linux box: 30 s were not enough.
    let done = t.event_within(Duration::from_secs(80), |v| v["type"] == "download" && v["state"] != "started").await;
    let done = done.unwrap_or_else(|| {
        // Whether the browser wrote the bytes and said nothing, or wrote none, and which browser it is.
        let written: Vec<_> = std::fs::read_dir(t.dir.join("app/media/browser/downloads"))
            .into_iter()
            .flatten()
            .flatten()
            .map(|f| (f.file_name(), f.metadata().map(|m| m.len()).ok()))
            .collect();
        let seen = t.seen.lock().unwrap();
        let events: Vec<_> = seen.iter().filter(|v| v["type"] == "download").collect();
        panic!("no finished download\nseen: {events:?}\nin the folder: {written:?}\nbrowser: {:?}", launch::chromium_path(None))
    });
    assert_eq!(done["state"], "completed", "{done}");
    assert_eq!((done["filename"].as_str(), done["size"].as_u64()), (Some("rep ort.txt"), Some(5)));
    let file = done["href"].as_str().unwrap().rsplit('/').next().unwrap();
    assert!(file.starts_with("a__") && file.ends_with("__rep_ort.txt"));
    assert_eq!(std::fs::read_to_string(t.dir.join("app/media/browser/downloads").join(file)).unwrap(), "hello");

    // The DOM mirror bootstraps past the page's CSP, then streams.
    let boot = engine.enable_dom_mode("a").await.unwrap().expect("mirror");
    assert_eq!(boot.iter().take(2).map(|e| e["type"].as_i64()).collect::<Vec<_>>(), [Some(4), Some(2)]);
    assert!(t.event(|v| v["type"] == "dom_event" && v["event"]["type"] == 3).await.is_some());
    engine.set_dom_emit("a", false).await;

    let resource = engine.fetch_resource("a", &format!("{url}/file")).await.unwrap().expect("resource");
    assert_eq!((resource.status, resource.body.as_slice()), (200, b"hello".as_slice()));
    assert!(engine.screenshot("a", ScreenshotOptions { full_page: true, ..ScreenshotOptions::default() }).await.unwrap().starts_with(&[0xff, 0xd8]));

    // Cookies and storage survive the browser.
    engine.destroy_context("a").await.unwrap();
    engine.close().await;
    assert_eq!(marked_processes(), 0, "processes left after close");
    let engine = t.engine(|_| {});
    engine.ensure_context("a").await.unwrap();
    assert_eq!(engine.evaluate("a", "[localStorage.getItem('k'), document.cookie]").await.unwrap(), json!(["v", "c=1"]));
    assert_eq!(engine.url_of("a").map(|u| u.url), Some(format!("{url}/")));

    // "Forget this site", live and on disk.
    assert_eq!(engine.site_data_records("a").await["records"][0]["displayName"], "127.0.0.1");
    assert_eq!(engine.forget_site("a", &["127.0.0.1".into()]).await, json!({ "supported": true, "removed": 1 }));
    assert_eq!(engine.evaluate("a", "[localStorage.getItem('k'), document.cookie]").await.unwrap(), json!([null, ""]));
    engine.close().await;
    assert_eq!(marked_processes(), 0, "processes left after close");
}

#[tokio::test(flavor = "multi_thread")]
async fn idle_contexts_then_the_browser_are_reaped() {
    let _one = ONE.lock().await;
    let Some(t) = Setup::new("reap") else { return };
    let engine = t.engine(|c| {
        c.inactivity_timeout = Duration::from_millis(100);
        c.browser_idle_timeout = Duration::from_millis(100);
    });
    engine.ensure_context("watched").await.unwrap();
    engine.ensure_context("idle").await.unwrap();
    let cast = engine.start_screencast("watched", ScreencastOptions::default()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    engine.sweep_idle().await;
    assert_eq!(engine.list_contexts().iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["watched"]);
    engine.stop_screencast("watched", Some(cast.viewer)).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    engine.sweep_idle().await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    engine.sweep_idle().await;
    assert!(!engine.is_launched());
    // It comes back on demand.
    engine.ensure_context("again").await.unwrap();
    assert!(engine.is_launched());
    engine.close().await;
}

/// The `chromium` engine: somebody else's browser over its WebSocket. The pane
/// gets one tab there, and closing the pane closes that tab only.
#[tokio::test(flavor = "multi_thread")]
async fn a_pane_on_a_running_chromium_leaves_it_alive() {
    use tokio::io::{AsyncBufReadExt, BufReader};
    let _one = ONE.lock().await;
    let Some(t) = Setup::new("sidecar") else { return };
    let url = serve().await;
    let mut theirs = tokio::process::Command::new(launch::chromium_path(None).unwrap())
        .args(["--headless", "--no-sandbox", "--remote-debugging-port=0", "about:blank"])
        .arg(format!("--user-data-dir={}", t.dir.join("theirs").display()))
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(theirs.stderr.take().unwrap()).lines();
    let endpoint = loop {
        let line = lines.next_line().await.unwrap().expect("no DevTools endpoint");
        if let Some((_, ws)) = line.split_once("DevTools listening on ") {
            break ws.trim().to_owned();
        }
    };
    tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
    let engine = t.engine(|_| {});
    engine.set_engine_hint("p", EngineKind::Chromium { cdp_endpoint: endpoint });
    assert_eq!(engine.navigate("p", &url, None).await.unwrap().title, "T");
    assert_eq!(engine.snapshot("p", None).await.unwrap()["elements"][0]["name"], "get");
    assert!(!engine.is_launched(), "no browser of ours for this pane");
    assert!(!engine.flush_storage_state("p").await);
    assert_eq!(engine.site_data_records("p").await["supported"], false);
    engine.destroy_context("p").await.unwrap();
    engine.close().await;
    assert!(theirs.try_wait().unwrap().is_none(), "their browser was closed");
    theirs.kill().await.unwrap();
}

/// At the ceiling the page left alone longest is closed; a watched page, an
/// agent's page and a page with unsent text are kept.
///
/// @covers BROWSER-LIMIT-01
#[tokio::test(flavor = "multi_thread")]
async fn at_the_ceiling_only_a_page_nobody_would_miss_is_closed() {
    let _one = ONE.lock().await;
    let Some(t) = Setup::new("ceiling") else { return };
    let url = serve().await;
    let engine = t.engine(|cfg| {
        cfg.max_contexts = 2;
        cfg.evict_idle = Duration::ZERO;
    });
    engine.navigate("typed", &url, None).await.unwrap();
    engine.evaluate("typed", "document.body.insertAdjacentHTML('beforeend', '<input id=i>'); document.getElementById('i').value = 'draft'").await.unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    engine.navigate("driven", &url, None).await.unwrap();
    engine.broadcast_agent_active("driven", true);
    let full = engine.navigate("third", &url, None).await;
    assert!(format!("{full:?}").contains("Max contexts (2) reached"), "{full:?}");
    engine.broadcast_agent_active("driven", false);
    engine.navigate("third", &url, None).await.unwrap();
    let mut open: Vec<String> = engine.list_contexts().into_iter().map(|c| c.id).collect();
    open.sort();
    assert_eq!(open, ["third", "typed"]);
}

/// The twin of Bun's cleanup timer: nobody calls the sweep, the engine does.
#[tokio::test(flavor = "multi_thread")]
async fn the_idle_timer_closes_what_nobody_uses_without_being_asked() {
    let _one = ONE.lock().await;
    let Some(t) = Setup::new("timer") else { return };
    let engine = t.engine(|c| {
        c.cleanup_interval = Duration::from_millis(100);
        c.inactivity_timeout = Duration::from_millis(100);
        c.browser_idle_timeout = Duration::from_millis(100);
    });
    engine.ensure_context("forgotten").await.unwrap();
    for _ in 0..100 {
        if !engine.is_launched() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(engine.list_contexts().is_empty() && !engine.is_launched());
    engine.close().await;
}

/// @covers BROWSER-REST-01
#[tokio::test(flavor = "multi_thread")]
async fn an_unwatched_page_stops_running_and_comes_back() {
    let _one = ONE.lock().await;
    let Some(t) = Setup::new("rest") else { return };
    let url = serve().await;
    let engine = t.engine(|c| c.rest_after = Duration::from_millis(300));
    engine.navigate("a", &url, None).await.unwrap();
    engine.evaluate("a", "(window.__n=0,function f(){window.__n++;requestAnimationFrame(f)}(),0)").await.unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    // Three seconds of a running page would be about 180 frames.
    let frames = engine.evaluate("a", "window.__n").await.unwrap().as_u64().unwrap();
    assert!(frames < 90, "the page kept animating while unwatched: {frames} frames");
    // A loaded machine draws the first frame after waking later than a tenth of a second.
    let mut after = frames;
    for _ in 0..50 {
        if after > frames {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        after = engine.evaluate("a", "window.__n").await.unwrap().as_u64().unwrap();
    }
    assert!(after > frames, "the woken page did not animate again");
    engine.close().await;
}

/// A site whose service worker answers its pages, as every installable app has. Each page it opens counts itself.
async fn serve_with_worker() -> String {
    const SITE: &str = "<!doctype html><title>S</title><script>document.cookie='opened='+(1+Number((document.cookie.match(/opened=([0-9]+)/)||[])[1]||0));\
navigator.serviceWorker.register('/sw.js').then(()=>navigator.serviceWorker.ready).then(()=>{document.title='ready'})</script>";
    const WORKER: &str = "const page=`PAGE`;self.addEventListener('install',e=>self.skipWaiting());self.addEventListener('activate',e=>e.waitUntil(clients.claim()));\
self.addEventListener('fetch',e=>{if(e.request.mode==='navigate')e.respondWith(new Response(page,{headers:{'content-type':'text/html'}}))})";
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let mut buf = [0u8; 4096];
            let n = socket.read(&mut buf).await.unwrap_or(0);
            let (kind, body) = match String::from_utf8_lossy(&buf[..n]).starts_with("GET /sw.js") {
                true => ("text/javascript", WORKER.replace("PAGE", SITE)),
                false => ("text/html", SITE.to_owned()),
            };
            let answer = format!("HTTP/1.1 200 OK\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            let _ = socket.write_all(answer.as_bytes()).await;
        }
    });
    url
}

/// @covers LOGINST-01
#[tokio::test(flavor = "multi_thread")]
async fn a_restored_session_does_not_open_the_site_and_a_close_cut_short_still_closes() {
    let _one = ONE.lock().await;
    let Some(t) = Setup::new("worker") else { return };
    let url = serve_with_worker().await;
    let engine = t.engine(|_| {});
    engine.navigate("a", &url, None).await.unwrap();
    for _ in 0..100 {
        if engine.evaluate("a", "document.title").await.unwrap() == "ready" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let read = |what: &'static str| {
        let engine = engine.clone();
        async move { engine.evaluate("a", what).await.unwrap() }
    };
    assert_eq!(read("document.title").await, "ready");
    assert_eq!(read("document.cookie").await, "opened=1");
    let state = json!({ "cookies": [], "origins": [{ "origin": url, "localStorage": [{ "name": "token", "value": "restored" }] }] });
    engine.import_storage_state("a", state).await.unwrap();
    assert_eq!(read("localStorage.token").await, "restored");
    // Once more, by the pane coming back to it: a third would be the tab the storage is written through.
    assert_eq!(read("document.cookie").await, "opened=2", "the site itself was opened to write its storage");

    // The caller gives up at once, as a request cut at its timeout does.
    let cut = tokio::time::timeout(Duration::from_millis(1), engine.destroy_context("a")).await;
    assert!(cut.is_err(), "the close ended before it could be cut");
    for _ in 0..100 {
        if engine.list_contexts().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(engine.list_contexts().is_empty(), "the page outlives a close whose caller left");
    engine.close().await;
}

/// Topics itself is such a site: it keeps the database of its drafts open.
///
/// @covers LOGINST-01
#[tokio::test(flavor = "multi_thread")]
async fn a_session_is_restored_while_the_site_holds_its_database_open() {
    const HOLD: &str = "new Promise((done, fail) => { const r = indexedDB.open('held', 1); \
r.onupgradeneeded = () => r.result.createObjectStore('s'); r.onerror = () => fail(r.error); \
r.onsuccess = () => { window.held = r.result; const t = held.transaction('s', 'readwrite'); t.objectStore('s').put('VALUE', 'k'); t.oncomplete = () => done(1); } })";
    const READ: &str = "new Promise((done, fail) => { const r = indexedDB.open('held'); r.onerror = () => fail(r.error); \
r.onsuccess = () => { const q = r.result.transaction('s').objectStore('s').get('k'); q.onsuccess = () => { r.result.close(); done(q.result); } } })";
    let _one = ONE.lock().await;
    let Some(t) = Setup::new("held") else { return };
    let url = serve_with_worker().await;
    let engine = t.engine(|_| {});
    engine.navigate("a", &url, None).await.unwrap();
    engine.evaluate("a", "localStorage.token = 'saved'").await.unwrap();
    engine.evaluate("a", &HOLD.replace("VALUE", "saved")).await.unwrap();
    let state = engine.export_storage_state("a").await.unwrap();

    engine.navigate("b", &url, None).await.unwrap();
    engine.evaluate("b", "window.before = 1").await.unwrap();
    engine.evaluate("b", &HOLD.replace("VALUE", "old")).await.unwrap();
    // A second tab of the same site, as a sign-in popup is: the pane leaving the site does not close it.
    let popup = format!("new Promise(done => {{ const w = window.open('{url}'); w.onload = () => w.eval(`{}`).then(done); }})", HOLD.replace("VALUE", "old"));
    engine.evaluate("b", &popup).await.unwrap();

    let restored = tokio::time::timeout(Duration::from_secs(10), engine.import_storage_state("b", state)).await;
    restored.expect("the restore waits for a database somebody holds").unwrap();
    assert_eq!(engine.evaluate("b", "localStorage.token").await.unwrap(), "saved");
    assert_eq!(engine.evaluate("b", READ).await.unwrap(), "saved");
    assert_eq!(engine.evaluate("b", "location.origin + ' ' + typeof window.before").await.unwrap(), format!("{url} undefined"), "the page is not signed in until it is opened again");
    engine.close().await;
}
