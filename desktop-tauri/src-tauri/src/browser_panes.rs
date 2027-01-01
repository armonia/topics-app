//! Native browser panes: creation, bounds, visibility, navigation, cookies,
//! site data, devtools, screenshots and the focus/selftest plumbing around them.
//! Moved out of lib.rs verbatim; the pane engine arms keep their cfg gates.

use super::*;
use crate::browser_profile::*;

pub(crate) mod downloads;
pub(crate) mod nav_events;
pub(crate) mod popups;
mod corner_mask;
#[cfg(target_os = "macos")]
mod return_repaint;
pub(crate) mod data_stores;
pub(crate) mod site_data;
pub(crate) mod store_reaper;
pub(crate) mod cookies;
pub(crate) mod selftests;
pub(crate) use downloads::*;
pub(crate) use nav_events::*;
pub(crate) use popups::*;
pub(crate) use corner_mask::*;
pub(crate) use data_stores::*;
// On macOS nothing outside the module names these: the Windows and Linux twins do.
#[cfg_attr(target_os = "macos", allow(unused_imports))]
pub(crate) use site_data::*;
pub(crate) use store_reaper::*;
pub(crate) use cookies::*;
// A release build keeps only the focus reader, which is reached by its path.
#[cfg_attr(not(debug_assertions), allow(unused_imports))]
pub(crate) use selftests::*;

/// L'ULTIMA URL che abbiamo chiesto noi a ogni pane browser (label → url).
///
/// Esiste per non chiedere MAI a WKWebView dov'è. `webview.url()` scende in
/// `wry::url_from_webview`, che fa `unwrap()` sull'URL della WKWebView: per una
/// pane appena montata quell'URL è `nil`, e l'unwrap PANICA sul main thread —
/// dentro un callback Objective-C, con un lock di wry in mano. Il `catch_unwind`
/// che c'era prende l'unwind ma non disfa il danno: il mutex resta AVVELENATO, e
/// da lì ogni `lock().unwrap()` di tauri-runtime-wry panica a sua volta
/// (522.313 panic in un log, tutti figli di uno). Il finale è un `abort()` —
/// l'app che si chiude da sola.
///
/// L'URL di una pane la decidiamo noi (`browser_open`/`browser_navigate`): è
/// uno stato nostro, e leggerlo da qui non può fallire.
///
/// Since `browser_open` stopped navigating a live view, this map is also what
/// the reuse branch reports back as "where the page is", so on macOS the KVO
/// observer of `URL` (`nav_record_state`) keeps it current: a click, a redirect
/// or a pushState inside the page overwrites the url we last asked for. It is
/// the same value WebKit hands the toolbar, read without touching the view.
pub(crate) static BROWSER_PANE_URL: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, String>>,
> = std::sync::OnceLock::new();
pub(crate) fn browser_pane_url_map() -> &'static std::sync::Mutex<std::collections::HashMap<String, String>> {
    BROWSER_PANE_URL.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}
/// Annota dove abbiamo mandato una pane. Il lock avvelenato non ci ferma: si
/// recupera il contenuto e si prosegue (`PoisonError::into_inner`), perché una
/// mappa di appunti non ha invarianti da proteggere.
pub(crate) fn remember_pane_url(label: &str, url: &str) {
    let mut m = browser_pane_url_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    m.insert(label.to_string(), url.to_string());
}
pub(crate) fn forget_pane_url(label: &str) {
    let mut m = browser_pane_url_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    m.remove(label);
}
pub(crate) fn last_pane_url(label: &str) -> Option<String> {
    let m = browser_pane_url_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    m.get(label).cloned()
}

// ───────────────────────── Native browser pane ─────────────────────────
//
// Electron parity: each browser pane is a real native child webview (own
// WebContent process), positioned over the React layout's pane slot — exactly
// like Electron's WebContentsView, and far lighter than streaming screenshots
// over WS. The client (useTauriNativeBrowser) owns the geometry: it measures the
// slot's rect every layout/resize/scroll and drives `browser_set_bounds`, and to
// keep HTML overlays (dropdowns/menus/modals) on top — native views always
// composite above web content — it parks the webview OFF-SCREEN via the same
// command when a popover overlaps it (the Electron shell hides the view the same
// way during resize / when chrome covers it).

/// Prefisso di ogni etichetta di pane browser. Distintivo apposta: non deve
/// collidere con la webview della UI ("main") né con nessuna etichetta di
/// finestra presente o futura.
pub(crate) const BROWSER_LABEL_PREFIX: &str = "browserpane-";

/// Pane la cui etichetta è BRUCIATA: id → generazione (assente = 0).
///
/// Una WKWebView il cui dispatcher ha il mutex avvelenato non si può più
/// chiudere — `Webview::close()` passa dallo stesso `window_id.lock().unwrap()`
/// di tutto il resto e panica. La vista resta quindi REGISTRATA nel manager di
/// tauri, e `browser_open` sullo stesso id ci ricadeva sopra col suo ramo di
/// riuso: «Ricrea la scheda» riconsegnava la stessa vista morta, cioè non
/// ricreava niente proprio nel caso per cui il pulsante esiste.
///
/// L'etichetta è l'unica cosa che si può cambiare: bruciata quella, la pane
/// conserva il suo id (che è come la chiamano il client, gli agenti e ogni
/// cache) e la prossima apertura nasce sotto un'etichetta nuova, quindi come
/// webview NUOVA. La vecchia resta appesa al manager finché la finestra non
/// muore: è già irrecuperabile, e non poterla nemmeno spostare è la ragione per
/// cui non la si può salvare, non un effetto di questa scelta.
pub(crate) static BURNED_PANE_LABELS: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, u32>>,
> = std::sync::OnceLock::new();
pub(crate) fn burned_pane_labels() -> &'static std::sync::Mutex<std::collections::HashMap<String, u32>> {
    BURNED_PANE_LABELS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// Generazione corrente dell'etichetta di una pane. 0 = mai bruciata.
pub(crate) fn pane_label_generation(id: &str) -> u32 {
    let m = burned_pane_labels().lock().unwrap_or_else(|e| e.into_inner());
    m.get(id).copied().unwrap_or(0)
}

/// Brucia l'etichetta corrente di una pane e restituisce la generazione nuova.
/// Da qui in poi `browser_label(id)` indica un'etichetta LIBERA, quindi
/// `browser_open` crea invece di riusare.
pub(crate) fn burn_pane_label(id: &str) -> u32 {
    let mut m = burned_pane_labels().lock().unwrap_or_else(|e| e.into_inner());
    let next = m.get(id).copied().unwrap_or(0).saturating_add(1);
    m.insert(id.to_string(), next);
    next
}

/// Per-pane webview label. Keep the prefix distinctive so it never collides with
/// the main UI webview ("main") or any future window label.
///
/// La generazione va in TESTA all'id e dentro il prefisso (`browserpane-~2~<id>`)
/// per due motivi: `browser_list` filtra per prefisso, che così continua a
/// vedere anche le pane rigenerate; e `~` non compare negli id (uuid/contextId),
/// quindi l'inverso `pane_id_from_label` resta senza ambiguità.
pub(crate) fn browser_label(id: &str) -> String {
    match pane_label_generation(id) {
        0 => format!("{BROWSER_LABEL_PREFIX}{id}"),
        gen => format!("{BROWSER_LABEL_PREFIX}~{gen}~{id}"),
    }
}

/// Inverso di `browser_label`: dall'etichetta all'id della pane. `None` se
/// l'etichetta non è di una pane browser.
pub(crate) fn pane_id_from_label(label: &str) -> Option<&str> {
    let rest = label.strip_prefix(BROWSER_LABEL_PREFIX)?;
    let Some(after) = rest.strip_prefix('~') else {
        return Some(rest);
    };
    // `~<gen>~<id>` — se il secondo `~` manca, l'etichetta non è nostra da
    // interpretare: meglio restituire il resto così com'è che inventare un id.
    match after.split_once('~') {
        Some((gen, id)) if !gen.is_empty() && gen.chars().all(|c| c.is_ascii_digit()) => Some(id),
        _ => Some(rest),
    }
}

/// Injected before any page script, on every navigation: a tiny console proxy so
/// the toolbar's console badge can show page log/warn/error counts (WKWebView has
/// no console-message delegate bridged). Buffers into `window.__topicsConsole`,
/// drained by useTauriBrowser's state poll. Idempotent + preserves native console.
pub(crate) const CONSOLE_PROXY_JS: &str = r#"(function(){
  if(window.__topicsConsoleInstalled)return;window.__topicsConsoleInstalled=true;
  window.__topicsConsole=[];var L=['log','info','warn','error','debug'],o={};
  function push(lvl,txt){try{window.__topicsConsole.push({level:lvl,text:String(txt).slice(0,2000)});
    if(window.__topicsConsole.length>500)window.__topicsConsole.shift();}catch(e){}}
  L.forEach(function(lvl){o[lvl]=console[lvl];console[lvl]=function(){
    try{push(lvl,Array.prototype.map.call(arguments,function(a){
      try{return typeof a==='string'?a:JSON.stringify(a)}catch(e){return String(a)}}).join(' '))}catch(e){}
    return o[lvl].apply(console,arguments);};});
  window.addEventListener('error',function(e){push('error',(e&&e.message||'error')+' @'+(e&&e.filename||'')+':'+(e&&e.lineno||0))});
  window.addEventListener('unhandledrejection',function(e){push('error','Unhandled promise rejection: '+((e&&e.reason)||''))});
})();"#;

/// `outerWidth`/`outerHeight` di una pane non sono mai 0: vedi il file. Senza,
/// Heray (anti-bot di Hetzner) respinge la prova di lavoro in ciclo.
pub(crate) const PANE_WINDOW_METRICS_JS: &str = include_str!("pane_window_metrics.js");

/// Panic firewall for webview-dispatcher-touching SYNC commands.
///
/// tauri-runtime-wry's `WryWebviewDispatcher` methods all do
/// `window_id.lock().unwrap()`; once ANY thread panics while holding that
/// lock the mutex is poisoned and every later dispatcher call panics too.
/// For a sync command the panic unwinds into wry's objc url_scheme_handler /
/// `on_message` FFI boundary, where unwinding is forbidden → `abort()` kills
/// the whole app (six identical SIGABRT reports 2026-07-10/11, stack:
/// browser_open → browser_navigate → WryWebviewDispatcher::navigate →
/// unwrap_failed; trigger = pane churn after a server kickstart). Catching
/// HERE keeps the panic below that boundary: the command returns Err, the
/// client surfaces/retries, and the pane self-heal path can recreate the
/// webview — one broken pane instead of every tab dying at once. The global
/// panic hook installed in `run()` still logs the payload first.
pub(crate) fn no_abort<T>(label: &str, f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(r) => r,
        Err(payload) => {
            let msg = payload
                .downcast_ref::<&str>()
                .map(|s| (*s).to_string())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "non-string panic payload".to_string());
            eprintln!("[no-abort] {label}: {msg}");
            Err(format!("{label} panicked: {msg}"))
        }
    }
}

/// Create (or, if it already exists, reuse) the native webview for a browser
/// pane and place it at the given window-relative rect.
///
/// `isolate: Some(true)` gives the NEW pane its own persistent
/// `WKWebsiteDataStore` keyed on `id` (per-topic cookie/localStorage isolation).
/// Optional + default-off on purpose: every existing pane lives in the SHARED
/// default store, so flipping isolation unconditionally would silently drop all
/// current logins. macOS 14+ only — on 13 wry silently falls back to the shared
/// default store (no error), so isolation degrades gracefully. Applies at
/// creation only: an already-open pane keeps whatever store it was built with
/// (the WKWebViewConfiguration is consumed inside wry) until closed + reopened.
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: data store identifier on WKWebView, per-pane data directory on the other two.
///
/// ── WHY THIS COMMAND IS `async` AND HOPS TO THE MAIN THREAD ────────────────
///
/// A SYNC `#[tauri::command]` runs INSIDE the IPC callback of the webview that
/// called it, which on Windows is a WebView2 COM callback. Building a webview
/// from there is the documented deadlock: tauri's own `WebviewBuilder::new`
/// says "on Windows, this function deadlocks when used in a synchronous command
/// or event handlers, you should use `async` commands and separate threads".
/// wry waits for `CreateCoreWebView2Environment/Controller` with
/// `webview2_com::wait_with_pump`, a NESTED message loop: it keeps pumping, so
/// the window stays alive and shortcuts keep working, but the completion
/// callback cannot be delivered while the outer COM call is on the stack and
/// the wait never ends. That is exactly the shape measured on 2.2.281: the pane
/// opens, the URL bar accepts the address, `browser_open` never answers, and
/// the client sits on `browser.native.initializing` forever because nothing
/// rejects either (`attemptNativeOpen` only sees resolve/reject).
///
/// `(async)` on a sync fn puts the body on the blocking pool, and
/// `run_on_main_thread` hands the real work back to the event loop, where a
/// nested pump is ordinary. Same medicine as `window_detach_space`, opposite
/// reason: there the hop was to REACH the main thread from a tokio worker, here
/// it is to reach it OUTSIDE the IPC callback. The body still runs on the main
/// thread, in the same order as before, so macOS behaviour is unchanged.
#[tauri::command(async)]
pub(crate) fn browser_open(
    app: tauri::AppHandle,
    id: String,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    isolate: Option<bool>,
    // Etichetta della finestra che DEVE ospitare la webview. Il client passa
    // `currentWindowLabel()`: così una pane aperta in un pop-out nasce figlia del
    // pop-out, non di `main`. Optional per compatibilità coi bundle vecchi (None
    // = `main`, il vecchio comportamento).
    window_label: Option<String>,
    // Born without sound: an agent opened it (browser_audio.rs). A view that is
    // alive keeps the state it has, which the person may have chosen.
    muted: Option<bool>,
) -> Result<BrowserOpenAnswer, String> {
    let (tx, rx) = std::sync::mpsc::channel::<Result<BrowserOpenAnswer, String>>();
    let app_for_main = app.clone();
    app.run_on_main_thread(move || {
        let out = no_abort("browser_open", move || {
            browser_open_inner(app_for_main, id, url, x, y, width, height, isolate, window_label, muted)
        });
        // The receiver is gone only if this command was cancelled; nobody to tell.
        let _ = tx.send(out);
    })
    .map_err(|e| format!("browser_open: {e}"))?;
    // Blocking is allowed here and nowhere else in this file: `(async)` on a sync
    // fn means the blocking pool, not a tokio worker. The answer is the real
    // outcome of the creation, so the client's promise still settles on the
    // truth - which is what keeps the spinner honest.
    rx.recv()
        .map_err(|_| "browser_open: the main thread dropped the task".to_string())?
}

/// What `browser_open` answers: whether it found the pane's view alive, and
/// where that view is. The client puts `url` in the address bar: for a reused
/// view it is the page the view is showing, not the (possibly stale) url the
/// pane asked for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct BrowserOpenAnswer {
    pub(crate) reused: bool,
    pub(crate) url: String,
}

/// What `browser_open` does with a pane id. Decided apart from tauri so the
/// rule can be tested.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BrowserOpenPlan {
    /// No live view under the pane's label (never opened, closed, or its label
    /// burned because it died): build one at the requested url.
    Create,
    /// A live view: keep its page as it is. `reparent` when the window asking
    /// for it is not the one hosting it (a pop-out taking a page from `main`).
    Reuse { reparent: bool },
}

/// THE RULE: an `open` of a live view never navigates it.
///
/// It used to navigate whenever the requested url differed from the last url
/// WE had asked for, which after any click, redirect or pushState inside the
/// page is every time. Every path that re-sends `browser_open` for a live id
/// then reloaded the page and lost what was in it (scroll, forms, SPA state,
/// sometimes the login): a ⌘R of the app, a remount that missed the client's
/// handoff, a pop-out. Changing the page of a live view is `browser_navigate`'s
/// job, and only its.
///
/// `requested_host` is the window that asked, when it exists. An unknown one
/// leaves the view where it is: moving it to a fallback window would take it
/// away from a window that still shows it.
pub(crate) fn plan_browser_open(
    view_alive: bool,
    current_host: Option<&str>,
    requested_host: Option<&str>,
) -> BrowserOpenPlan {
    if !view_alive {
        return BrowserOpenPlan::Create;
    }
    let reparent = matches!((current_host, requested_host), (Some(cur), Some(want)) if cur != want);
    BrowserOpenPlan::Reuse { reparent }
}

/// Drop what `browser_set_bounds` remembers about a pane's frame and corners.
///
/// After a reparent the numbers are relative to ANOTHER window: the cache would
/// skip the very first push in the new window when it repeats the last rect of
/// the old one (both park off-screen at the same rect), leaving the view framed
/// for a parent it no longer has, and the corner mask computed on the old
/// window's size.
pub(crate) fn forget_pane_geometry(id: &str) {
    if let Ok(mut g) = browser_bounds_cache().lock() {
        g.remove(id);
    }
    #[cfg(target_os = "macos")]
    if let Ok(mut g) = browser_corner_cache().lock() {
        g.remove(id);
    }
}

/// Where a reused view is: what the shell knows (WebKit's own url, or the last
/// one we asked for), or, failing that, what the pane asked for.
pub(crate) fn reused_view_url(known: Option<String>, requested: &str) -> String {
    known.filter(|u| !u.is_empty()).unwrap_or_else(|| requested.to_string())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn browser_open_inner(
    app: tauri::AppHandle,
    id: String,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    isolate: Option<bool>,
    window_label: Option<String>,
    muted: Option<bool>,
) -> Result<BrowserOpenAnswer, String> {
    use tauri::Manager;
    let label = browser_label(&id);
    let live = app.get_webview(&label);
    let requested_window = window_label.as_deref().and_then(|l| app.get_window(l));
    let plan = plan_browser_open(
        live.is_some(),
        live.as_ref().map(|wv| wv.window().label().to_string()).as_deref(),
        requested_window.as_ref().map(|w| w.label()),
    );
    if let (BrowserOpenPlan::Reuse { reparent }, Some(wv)) = (plan, live) {
        if reparent {
            if let Some(target) = &requested_window {
                // The same view, moved: its WebContent, history, scroll and
                // session go with it. Supported by tauri 2.11 + wry 0.55 on all
                // three engines (`unstable` feature, see Cargo.toml): an NSView
                // added to the new window's content view, `SetParent` of the
                // WebView2 host window, the GTK widget moved to the new vbox.
                // A failure is NOT harmless: tauri-runtime-wry detaches the view
                // from its old window before it knows the move will succeed.
                match wv.reparent(target) {
                    Ok(()) => forget_pane_geometry(&id),
                    Err(e) => eprintln!("[browser_open] {id}: reparent to {} failed: {e}", target.label()),
                }
            }
        }
        // "Where are you?" is NOT asked of the WKWebView: `wv.url()` goes down
        // to `wry::url_from_webview`, which `unwrap()`s a URL that is `nil` for
        // a freshly mounted pane and PANICS on the main thread with a wry lock
        // held (crash of 5 August, 522,313 panics cascading from one). On macOS
        // the answer is the map the KVO observer keeps current.
        // Only WebView2 is asked: it reads `Source`, which is always a URL.
        // WebKitGTK answers "" when the page has no `uri` yet (a first load
        // cancelled or turned into a download), and tauri-runtime-wry then
        // `expect`s a parse of it with the dispatcher lock held: a panic that
        // poisons the pane. Linux falls back to the map, or to the URL asked.
        #[cfg(not(target_os = "windows"))]
        let known = last_pane_url(&label);
        #[cfg(target_os = "windows")]
        let known = wv.url().ok().map(|u| u.to_string()).or_else(|| last_pane_url(&label));
        let current = reused_view_url(known, &url);
        // No radius and no island here: the client sends both with its next
        // bounds, as it always did for the radius.
        browser_set_bounds(app, id, x, y, width, height, None, None)?;
        return Ok(BrowserOpenAnswer { reused: true, url: current });
    }
    // Parenta la webview alla finestra che OSPITA la pane, non a `main` per
    // default. Cablare `main` faceva nascere OGNI pane browser figlia della
    // finestra principale ovunque vivesse: in un pop-out compariva sopra main
    // (coordinate del pop-out proiettate su main) e sopravviveva alla chiusura
    // del pop-out come webview orfana — nessuno la distruggeva (incidente delle
    // 9 pane del 2026-07-20). Come figlia della finestra giusta, viene distrutta
    // insieme ad essa. Fallback a `main` per etichetta mancante/sconosciuta
    // (bundle vecchio, o finestra chiusa nel frattempo).
    let host_label = window_label.as_deref().unwrap_or("main");
    let window = app
        .get_window(host_label)
        .or_else(|| app.get_window("main"))
        .ok_or("no host window")?;
    let parsed: tauri::Url = url.parse().map_err(|_| format!("bad url: {url}"))?;
    // window.open / target=_blank: wry's WKUIDelegate asks this handler what to
    // do (with NO handler set the popup was silently dropped). We still never
    // spawn a detached native window, but we no longer navigate the pane IN
    // PLACE either: that made the page you were reading disappear, which is not
    // what `_blank` means anywhere else. The request is queued per pane and the
    // client's poll drains it and opens a SECOND TAB in the same strip, exactly
    // like Chrome. Non-web schemes are denied silently.
    //
    // Queueing rather than emitting: the handler runs inside the UI delegate on
    // the main thread, and a Mutex push is the cheapest thing that cannot
    // re-enter WebKit mid-delegate. A window.open WITH a size is a popup, not
    // a tab, and gets a real window that keeps its opener: `answer_new_window`.
    let nw_label = label.clone();
    let nw_app = app.clone();
    // Nasce già con la sua URL: annotarla qui evita che il primo remount della
    // pane la creda «sconosciuta» e ri-navighi su una pagina che sta già
    // caricando.
    remember_pane_url(&label, &url);
    let mut builder = tauri::webview::WebviewBuilder::new(&label, tauri::WebviewUrl::External(parsed))
        .initialization_script(CONSOLE_PROXY_JS)
        .initialization_script(crate::browser_network_js::NETWORK_PROXY_JS)
        .initialization_script(PANE_WINDOW_METRICS_JS)
        .on_permission_request(site_permission)
        // Il pid del WebContent si registra QUI, a pagina caricata, non solo al
        // campionamento di `perf_metrics`.
        //
        // Il motivo è l'ordine dei tempi: `_webProcessIdentifier` ritorna 0
        // finché il contenuto non è caricato, e la lettura deve passare dal main
        // thread — quindi `refresh_webview_content_pids` scrive per il giro DOPO.
        // Chi apriva una scheda e ci passava sopra il mouse subito leggeva
        // «non ancora misurato», e non è un dettaglio: è la prima impressione
        // della funzione, e invita a non riprovare.
        //
        // `on_page_load` scatta esattamente quando il processo esiste, quindi al
        // primo passaggio del mouse il numero c'è già. Il campionamento resta
        // come rete: copre i reload (WebContent nuovo) e le webview aperte prima
        // che questo hook esistesse.
        //
        // Il corpo e macOS-only per forza: legge `_webProcessIdentifier`, che e
        // una SPI di WebKit. Il gate pero mancava, e non su una riga qualsiasi:
        // `platform.inner()` su Windows non esiste proprio (li si chiama
        // `controller()`), quindi questo blocco NON COMPILAVA ne su Linux ne su
        // Windows. Non se n'era accorto nessuno perche il Mac guarda solo il
        // proprio ramo e la CI cross-platform parte sui tag `tauri-v*`: la prima
        // release a toccarla sarebbe morta in build. Lo becca ora
        // `scripts/check-cross-shell.sh`.
        .on_page_load(|_webview, _payload| {
            if matches!(_payload.event(), tauri::webview::PageLoadEvent::Started) {
                if let Some(pane) = pane_id_from_label(_webview.label()) {
                    crate::browser_audio::note_new_page(pane);
                }
            }
            #[cfg(target_os = "macos")]
            {
                // A page arrived: its white ground back (see browser_identity).
                if matches!(_payload.event(), tauri::webview::PageLoadEvent::Started) {
                    crate::browser_identity::set_ground(&_webview, true);
                }
                let label = _webview.label().to_string();
                let _ = _webview.with_webview(move |platform| {
                    let pid =
                        unsafe { web_process_identifier(platform.inner() as *mut crate::mac::Object) };
                    if pid > 0 {
                        if let Ok(mut m) = webview_content_pid_map().lock() {
                            m.insert(label, pid);
                        }
                    }
                });
            }
        })
        .on_new_window(move |url, features| answer_new_window(&nw_app, &nw_label, url, features));
    // See POPUP_CLOSE_FROM_PANE_JS: the pane carries the popup's `close()`.
    #[cfg(target_os = "macos")]
    {
        builder = builder.initialization_script(POPUP_CLOSE_FROM_PANE_JS);
    }
    // L'isolamento si chiede con due leve diverse, e non e' una ridondanza:
    // `data_store_identifier` e' documentato da tauri come «macOS/iOS», e wry lo
    // implementa solo su WKWebView. Fuori da li' quella riga scriveva un attributo
    // che non leggeva nessuno, quindi ogni pane di Windows e Linux nasceva nel
    // profilo condiviso: `isolate: true` diceva il falso. La leva che i due motori
    // hanno davvero e' la cartella. Vedi `pane_store_dir` per il prezzo in processi.
    #[cfg(target_os = "macos")]
    {
        let store = isolate.unwrap_or(false).then(|| data_store_uuid_for(pane_profile(&app, &id).store_name(&id)));
        builder = match crate::browser_identity::pane_configuration(store) {
            Some(config) => builder.with_webview_configuration(config),
            None => match store {
                Some(store) => builder.data_store_identifier(store),
                None => builder,
            },
        };
    }
    #[cfg(not(target_os = "macos"))]
    if isolate.unwrap_or(false) {
        // Nessuna cartella risolvibile = nessun isolamento, e la pane nasce nel
        // profilo condiviso. E' lo stesso degrado silenzioso che macOS ha sui
        // sistemi vecchi di 14: si perde la separazione, non la pane.
        match pane_store_dir(&app, pane_profile(&app, &id).store_name(&id)) {
            Some(dir) => {
                // La cartella si crea qui e non la si lascia al motore. WebView2
                // la sua user-data folder se la fa da solo, ma su WebKitGTK il
                // barattolo dei cookie e' un file che wry indica per path
                // (`<dir>/cookies`) prima che qualcuno abbia creato `<dir>`: la
                // sessione non si salverebbe, e nessuno lo direbbe. Se la
                // creazione fallisce si prosegue lo stesso, con una riga di log:
                // il motore ha ancora la sua occasione di crearla, e rinunciare
                // all'isolamento in silenzio sarebbe il guasto peggiore.
                if let Err(e) = std::fs::create_dir_all(&dir) {
                    eprintln!("[browser_open] {id}: {} non creata: {e}", dir.display());
                }
                builder = builder.data_directory(dir);
            }
            None => eprintln!("[browser_open] {id}: nessuna cartella dati, la pane non sara' isolata"),
        }
    }
    // Cloned for the (move) download closure below — `id` itself is still needed
    // after add_child() returns (see apply_browser_corner_mask below).
    let dl_pane_id = id.clone();
    window
        .add_child(
            builder
                .on_download(move |_webview, event| {
                    use tauri::webview::DownloadEvent;
                    match event {
                        DownloadEvent::Requested { url, destination } => {
                            let url_s = url.to_string();
                            // LA DESTINAZIONE ARRIVA GIÀ DECISA, E RISCRIVERLA ERA IL
                            // MOTIVO PER CUI «I DOWNLOAD NON VANNO».
                            //
                            // wry la calcola in `download_policy` (wkwebview/download.rs):
                            // cartella Download di sistema + il nome SUGGERITO dalla
                            // risposta (cioè Content-Disposition, quando c'è) + un
                            // contatore `(1)`, `(2)`… finché il path è libero.
                            //
                            // Qui sopra la si buttava via per ricomporla dall'ultimo
                            // pezzo dell'URL, e si perdevano entrambe le cose. Misurato
                            // con una probe wry isolata, stessa versione:
                            //   · `…/files?id=42` con Content-Disposition report-2026.zip
                            //     → salvato come «files», senza estensione;
                            //   · stesso file due volte → WKDownload NON sovrascrive:
                            //     fallisce con «cancelled», nessun file su disco. Cioè
                            //     il secondo download di qualunque cosa non arriva.
                            // Rispettando il path di wry: nome giusto e «report-2026 (1).zip».
                            //
                            // Se il path proposto fosse relativo (nessuna cartella
                            // Download rilevata: wry ripiega sulla cwd) lo si àncora a
                            // ~/Downloads, che è dove l'utente lo va a cercare.
                            if destination.is_relative() {
                                if let Ok(home) = std::env::var("HOME") {
                                    let name = destination
                                        .file_name()
                                        .map(std::ffi::OsStr::to_os_string)
                                        .unwrap_or_else(|| std::ffi::OsString::from("download"));
                                    *destination = std::path::PathBuf::from(home).join("Downloads").join(name);
                                }
                            }
                            let filename = destination
                                .file_name()
                                .map(|n| n.to_string_lossy().to_string())
                                .filter(|s| !s.is_empty())
                                .unwrap_or_else(|| "download".to_string());
                            let id = DOWNLOAD_ID.fetch_add(1, Ordering::SeqCst);
                            // See "WHY A DOWNLOAD IS STAGED": WebKit writes into a
                            // folder of the app, the Downloads folder only receives
                            // the finished file, off the main thread.
                            #[cfg(target_os = "macos")]
                            let deliver_to = tauri::Manager::path(&_webview)
                                .app_data_dir()
                                .ok()
                                .and_then(|root| stage_download_destination(&download_staging_dir(&root, id), destination));
                            #[cfg(not(target_os = "macos"))]
                            let deliver_to: Option<std::path::PathBuf> = None;
                            let saved = destination.to_string_lossy().to_string();
                            if let Ok(mut p) = DOWNLOAD_PENDING.lock() {
                                // Bound the pending set: an orphaned Requested (cancelled /
                                // redirected URL / no matching Finished) would otherwise leak
                                // for the process lifetime. 64 is far more than ever in flight;
                                // evict oldest-first.
                                if p.len() >= 64 {
                                    let overflow = p.len() - 63;
                                    p.drain(0..overflow);
                                }
                                p.push(DownloadPending {
                                    url: url_s.clone(),
                                    id,
                                    saved: saved.clone(),
                                    pane_id: dl_pane_id.clone(),
                                    filename: filename.clone(),
                                    deliver_to,
                                });
                            }
                            push_download_event(DownloadEventMsg {
                                kind: "start".into(),
                                id: id.to_string(),
                                url: url_s,
                                filename,
                                success: false,
                                state: "progressing".into(),
                                saved_path: saved,
                                note: String::new(),
                                pane_id: dl_pane_id.clone(),
                            });
                        }
                        DownloadEvent::Finished { url, path: _, success } => {
                            // Off the main thread: delivering the file may wait on
                            // the macOS permission dialog for the Downloads folder.
                            let url_s = url.to_string();
                            let pane = dl_pane_id.clone();
                            std::thread::spawn(move || finish_download(&url_s, success, &pane));
                        }
                        _ => {}
                    }
                    true
                }),
            tauri::LogicalPosition::new(x, y),
            tauri::LogicalSize::new(width.max(1.0), height.max(1.0)),
        )
        .map_err(|e| e.to_string())?;
    // Same main-thread turn as the creation: the page has not run a line yet.
    if let Some(wv) = app.get_webview(&label) {
        let muted = muted.unwrap_or_else(|| crate::browser_audio::is_muted(&id));
        crate::browser_audio::note_muted(&id, muted);
        crate::browser_audio::apply(&wv, muted);
        crate::browser_audio::watch(&wv, &id);
    }
    // Windows: the app's own chords (Ctrl+W, Ctrl+1-9, Ctrl+Shift+Tab, Esc,
    // Ctrl+R) would end in this pane and stop there. The accelerator hook gives
    // them back to the renderer of the window that hosts the pane. `window`, not
    // `host_label`: the label may have fallen back to "main" above, and the
    // forward has to land where the pane actually lives.
    #[cfg(target_os = "windows")]
    if let Some(wv) = app.get_webview(&label) {
        chords_win::install(&app, &wv, window.label());
    }
    // AND THE KEYBOARD GOES BACK TO THE CLIENT, WHICH IS WHAT A NEW PANE IS FOR.
    //
    // A WebView2 created as a child takes the keyboard the moment it exists. The
    // client had just focused the address bar of the new tab (`focusUrlBar`,
    // 50ms after mount) and that focus becomes void: the UI webview lost the
    // window's focus, its `document.activeElement` falls back to BODY, and every
    // key from there on is delivered to a page nobody can see, because a brand
    // new pane is parked off-screen until it has a url.
    //
    // That is the whole "the pane opens and stays empty" report on Windows: you
    // open a browser pane, you type an address, and nothing appears. Measured on
    // 2026-09-07 on the real machine (card 99a9a8bd): the same build navigates
    // and paints - 73.6% of the window - when the address is delivered through a
    // channel that does not depend on the window focus, and the typed one never
    // reaches the client at all.
    //
    // `window`, not `host_label`, for the same reason as the hook above: a
    // pop-out must get its own keyboard back, not main's.
    //
    // `Webview::set_focus` and not a hand-written per-engine call: wry maps it to
    // exactly `MoveFocus(PROGRAMMATIC)` on WebView2 and to `grab_focus` on
    // WebKitGTK, which is the whole content this would have had. macOS is left
    // out on purpose: nothing there was ever reported, and the pane creation is
    // not the place to start moving the first responder around.
    #[cfg(not(target_os = "macos"))]
    if let Some(ui) = app.get_webview(window.label()) {
        if let Err(e) = ui.set_focus() {
            eprintln!("[browser_open] {id}: keyboard not returned to the client: {e}");
        }
    }
    // Structural FPS fix: make the pane's frame changes instant (no implicit CA
    // animation to stack during a divider/sidebar/window-resize move).
    #[cfg(target_os = "macos")]
    if let Some(wv) = app.get_webview(&label) {
        // Same main-thread turn as the creation: nothing has been drawn yet.
        crate::browser_identity::set_ground(&wv, false);
        disable_layer_implicit_animations(&wv);
        install_nav_failure_hook(&wv, &id);
        // After the failure hook: that one populates the pointer→pane map both
        // read, and the KVO callback drops anything it cannot resolve to a pane.
        install_nav_state_observer(&wv, &id);
        install_page_dialogs(&wv);
        if let Some((win_w, win_h)) = webview_window_logical_size(&wv) {
            // Card radius unknown at create; the client's first bounds push carries it.
            apply_browser_corner_mask(&wv, &id, x, y, width, height, win_w, win_h, 0.0, false);
        }
    }
    Ok(BrowserOpenAnswer { reused: false, url })
}

/// Navigate an existing browser pane to a new URL.
// ENGINES: wkwebview, webview2, webkitgtk - portable: one tauri webview call, no per-engine branch.
#[tauri::command]
pub(crate) fn browser_navigate(app: tauri::AppHandle, id: String, url: String) -> Result<(), String> {
    no_abort("browser_navigate", move || browser_navigate_inner(app, id, url))
}

pub(crate) fn browser_navigate_inner(app: tauri::AppHandle, id: String, url: String) -> Result<(), String> {
    use tauri::Manager;
    let wv = app
        .get_webview(&browser_label(&id))
        .ok_or("no such browser pane")?;
    let parsed: tauri::Url = url.parse().map_err(|_| format!("bad url: {url}"))?;
    // Annotato PRIMA: se la navigate fallisce il peggio è un appunto in più, se
    // riesce l'appunto c'è di sicuro (nessuna finestra in cui la mappa mente
    // dicendo che siamo ancora dov'eravamo).
    remember_pane_url(&browser_label(&id), &url);
    wv.navigate(parsed).map_err(|e| e.to_string())
}

/// Reposition/resize a browser pane. To HIDE it (e.g. a dropdown overlaps it, the
/// tab is inactive, or a pane-resize is in flight) the client passes an
/// off-screen origin — keeping the native view alive (no reload) but out of the
/// way so HTML overlays show through.
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: layer geometry on WKWebView, plain bounds elsewhere.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) fn browser_set_bounds(
    app: tauri::AppHandle,
    id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    // Rounded-card radius of the HOST pane (floating-splits cards) — 0/absent =
    // square unless window-flush. Optional so older bundles keep working.
    radius: Option<f64>,
    // The page is an island (see `corner_plan`): round all four corners to
    // `radius`. Absent from older bundles, which keep the window-corner rule.
    card: Option<bool>,
) -> Result<(), String> {
    no_abort("browser_set_bounds", move || {
        browser_set_bounds_inner(app, id, x, y, width, height, radius, card.unwrap_or(false))
    })
}

/// X the client parks hidden panes at (see `useTauriBrowser.ts`).
const PARKED_X_THRESHOLD: f64 = -50000.0;

/// True when this push brings a pane on screen: its first push, or one that
/// follows a park off-screen.
pub(crate) fn coming_on_screen(prev: Option<(f64, f64, f64, f64)>, next: (f64, f64, f64, f64)) -> bool {
    let next_visible = next.0 > PARKED_X_THRESHOLD;
    next_visible && prev.map_or(true, |p| p.0 <= PARKED_X_THRESHOLD)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn browser_set_bounds_inner(
    app: tauri::AppHandle,
    id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    radius: Option<f64>,
    card: bool,
) -> Result<(), String> {
    use tauri::Manager;
    let wv = app
        .get_webview(&browser_label(&id))
        .ok_or("no such browser pane")?;
    // Skip redundant identical re-pushes (poll / ResizeObserver re-send the same rect
    // when nothing moved): setting identical bounds is a no-op, so we avoid the move FFI
    // + window-size FFI + corner mask on those frames.
    let rect = (x, y, width, height);
    let needs_repaint_nudge;
    {
        let mut g = match browser_bounds_cache().lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let prev = g.get(&id).copied();
        if prev == Some(rect) {
            return Ok(());
        }
        needs_repaint_nudge = coming_on_screen(prev, rect);
        g.insert(id.clone(), rect);
    }
    wv.set_position(tauri::LogicalPosition::new(x, y))
        .map_err(|e| e.to_string())?;
    wv.set_size(tauri::LogicalSize::new(width.max(1.0), height.max(1.0)))
        .map_err(|e| e.to_string())?;
    if needs_repaint_nudge && width >= 4.0 && height >= 4.0 {
        // A view that was created or parked off-screen can come back showing a
        // black surface until its size really changes (card 155df43f). Bounce
        // the size by one pixel so the compositor allocates and paints it.
        wv.set_size(tauri::LogicalSize::new(width + 1.0, height))
            .map_err(|e| e.to_string())?;
        wv.set_size(tauri::LogicalSize::new(width, height))
            .map_err(|e| e.to_string())?;
    }
    // Re-evaluate which corners are flush with the window edge (it changes as the
    // pane moves/resizes) and round only those — cached, so the objc work runs only
    // when the flush state actually changes (not every drag frame). See apply_browser_corner_mask.
    #[cfg(target_os = "macos")]
    if let Some((win_w, win_h)) = webview_window_logical_size(&wv) {
        apply_browser_corner_mask(&wv, &id, x, y, width, height, win_w, win_h, radius.unwrap_or(0.0), card);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (radius, card);
    Ok(())
}

/// Really show/hide a browser pane's native webview.
///
/// The inherited way to "hide" a pane is `browser_set_bounds({0,0,0,0})` — an
/// ELECTRON workaround (WebContentsView exposes no setVisible) that we carried
/// over unexamined. It does not hide anything as far as WebKit is concerned:
/// visibility is derived from `isHiddenOrHasHiddenAncestor` + window occlusion,
/// never from the rect. A zero-sized pane is therefore a fully VISIBLE page —
/// rAF keeps firing, timers stay unthrottled, and WebKit never runs the
/// background-page memory reclaim.
///
/// What that cost, measured on Attilio's box: 20 live WebContent processes
/// holding 6374 MB of footprint against ~130 MB actually resident. The OS had
/// compressed the difference and the machine sat at 23.7/24 GB of swap — the
/// paging, not the GPU, is what made the UI stutter with many panes open.
///
/// On macOS a pane shown again is then woken and resized (`return_repaint`).
///
/// `hide()` maps to `setHidden:` (wry `set_visible`), which flips WebKit's
/// ActivityState::IsVisible: the page goes to visibilityState "hidden", rAF
/// stops, timers throttle, and the content process becomes reclaimable. This is
/// what Safari does to background tabs. Bounds are deliberately left untouched
/// while hidden, so re-showing is instant and needs no geometry round-trip.
// ENGINES: wkwebview, webview2, webkitgtk - portable: tauri show/hide on the webview.
#[tauri::command]
pub(crate) fn browser_set_visible(app: tauri::AppHandle, id: String, visible: bool) -> Result<(), String> {
    no_abort("browser_set_visible", move || {
        use tauri::Manager;
        let wv = app
            .get_webview(&browser_label(&id))
            .ok_or("no such browser pane")?;
        if visible {
            wv.show().map_err(|e| e.to_string())?;
        } else {
            wv.hide().map_err(|e| e.to_string())?;
        }
        #[cfg(target_os = "macos")]
        return_repaint::after_visibility(&wv, &id, visible);
        Ok(())
    })
}

/// Page zoom of a browser pane: the page lays out at its frame divided by this.
///
/// It is how the Mac shows a page at the size of another device that is using
/// it (TOPIC-BROWSER-05): an iPad pane of 1180x820 does not fit a 900px slot,
/// so the frame is scaled to fit and the zoom makes the page lay out at
/// 1180x820 inside it. `innerWidth` and the media queries see the iPad, and the
/// iPad's mirror of the page needs no scaling at all.
///
/// Not CSS `zoom` on the document: that one changes neither `innerWidth` nor
/// the media queries, and the recorder would copy it into every mirror.
///
/// Floor 0.05, the client's MIN_PAGE_ZOOM (paneViewport.ts): a pane can be a
/// tenth of the window, and WKWebView still lays a 1180x820 page out exactly in
/// a 59x41 frame at 0.05 (measured).
// ENGINES: wkwebview, webview2, webkitgtk - portable: tauri webview zoom (pageZoom on WKWebView).
#[tauri::command]
pub(crate) fn browser_set_page_zoom(app: tauri::AppHandle, id: String, zoom: f64) -> Result<(), String> {
    no_abort("browser_set_page_zoom", move || {
        use tauri::Manager;
        if !zoom.is_finite() || zoom <= 0.0 {
            return Err(format!("invalid page zoom {zoom}"));
        }
        let wv = app
            .get_webview(&browser_label(&id))
            .ok_or("no such browser pane")?;
        wv.set_zoom(zoom.clamp(0.05, 1.0)).map_err(|e| e.to_string())
    })
}

/// Sidebar-slide handoff: land a browser pane's FIXED-duration move on the Core
/// Animation clock in ONE IPC, instead of the ~12 rAF-driven `browser_set_bounds`
/// hops whose IPC jitter made the native view visibly stutter against the
/// composited DOM slide (same fix, same rationale as `vibrancy_animate_regions`).
///
/// Native FLIP: the FINAL frame is committed instantly (model value — the exact
/// same path as a plain set_bounds, cache + corner mask included), then ONE
/// EXPLICIT CABasicAnimation slides `transform.translation.x` from `from_dx`
/// (the pane's current visual offset from its final slot, in logical px) to 0.
/// Explicit animations bypass the layer's nulled actions dict
/// (`disable_layer_implicit_animations` only blocks IMPLICIT action lookup), so
/// this animates even though plain frame changes stay deliberately instant.
/// The client suppresses its per-frame pushes for the slide's lifetime and its
/// transitionend settle re-pushes pixel-exact bounds afterwards.
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: CoreAnimation on WKWebView, immediate bounds elsewhere.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) fn browser_animate_bounds(
    app: tauri::AppHandle,
    id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    from_dx: f64,
    duration_ms: f64,
    timing: [f64; 4],
    radius: Option<f64>,
    // Same as `browser_set_bounds`: the page is an island.
    card: Option<bool>,
) -> Result<(), String> {
    no_abort("browser_animate_bounds", move || {
        #[cfg(target_os = "macos")]
        let anim_app = app.clone();
        // Commit the final frame first (model value, cache, corner mask).
        browser_set_bounds_inner(app, id.clone(), x, y, width, height, radius, card.unwrap_or(false))?;
        #[cfg(target_os = "macos")]
        if from_dx.abs() >= 1.0 && duration_ms > 0.0 {
            use tauri::Manager;
            if let Some(wv) = anim_app.get_webview(&browser_label(&id)) {
                let _ = wv.with_webview(move |platform| unsafe {
                    use crate::mac::*;
                    let view = platform.inner() as id;
                    if view == nil {
                        return;
                    }
                    let layer: id = msg_send![view, layer];
                    if layer == nil {
                        return;
                    }
                    let key_path_ns = nsstring("transform.translation.x");
                    let key_path: id = objc2::rc::Retained::as_ptr(&key_path_ns) as id;
                    let anim: id = msg_send![class!(CABasicAnimation), animationWithKeyPath: key_path];
                    let from_num: id = msg_send![class!(NSNumber), numberWithDouble: from_dx];
                    let to_num: id = msg_send![class!(NSNumber), numberWithDouble: 0.0f64];
                    let _: () = msg_send![anim, setFromValue: from_num];
                    let _: () = msg_send![anim, setToValue: to_num];
                    let _: () = msg_send![anim, setDuration: (duration_ms / 1000.0)];
                    let tf = ca_timing_for(timing);
                    let _: () = msg_send![anim, setTimingFunction: tf];
                    // Default removedOnCompletion=YES → the layer settles at the
                    // model value (translation 0 = the committed final frame).
                    let key_ns = nsstring("topics-sidebar-slide");
                    let key: id = objc2::rc::Retained::as_ptr(&key_ns) as id;
                    let _: () = msg_send![layer, addAnimation: anim, forKey: key];
                });
            }
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (from_dx, duration_ms, timing);
        Ok(())
    })
}

/// Put a browser pane's native view ON TOP of the other native views in its
/// window, without touching its geometry or its page.
///
/// Z order between two child webviews of one window is CREATION ORDER and
/// nothing else: wry adds every child with `addSubview:` (`wkwebview/mod.rs`),
/// which appends, and `set_bounds` only calls `setFrame:`, which never
/// reorders. So a pane opened after a floating browser window covers it, and no
/// amount of repositioning brings the window back up.
///
/// Measured with `tools/wkzprobe z` (card e0821533): created-last wins, a
/// `set_bounds` on the lower view does not reorder, this call does, and the
/// raised page keeps its state (no reload, the random token the page minted at
/// birth is still there afterwards).
///
/// `addSubview:positioned:relativeTo:` ALONE, on a view that already sits in
/// `parent`: AppKit reorders it in place, with no `willMoveToSuperview:`
/// callback, and the view stays its window's first responder. A
/// `removeFromSuperview` before it reorders just the same but hands the first
/// responder to the NSWindow, so whoever is typing in the raised page loses the
/// keyboard at every raise, while the DOM (`document.activeElement`, the page
/// token) notices nothing. Measured with AppKit on NSTextView and WKWebView
/// (review of card e0821533); `wkzprobe z` checks it as
/// `first-responder-survives-the-raise`.
// ENGINES: wkwebview, webview2 - both measured with tools/wkzprobe, one backend each, same six verdicts. AppKit (card e0821533): subview order, raised in place with addSubview:positioned:above:. Win32 (card 2e7e769c): z order of the WRY_WEBVIEW container HWNDs, raised in place with SetWindowPos HWND_TOP plus SWP_NOMOVE|SWP_NOSIZE|SWP_NOACTIVATE, and falsified, since commenting out that one call flips raise-wins to false.
// ENGINES-GAP: webkitgtk - panes are pack_start-ed into one GtkBox and never overlap, so there is no z order to raise; browser_linux::raise is a no-op on purpose, since the GdkWindow::raise it used to make changed no verdict of the GTK probe (sonda-gtk.yml run 37168587456: raise-wins=false with and without it).
#[tauri::command]
pub(crate) fn browser_raise(app: tauri::AppHandle, id: String) -> Result<(), String> {
    no_abort("browser_raise", move || {
        use tauri::Manager;
        let wv = app
            .get_webview(&browser_label(&id))
            .ok_or("no such browser pane")?;
        #[cfg(target_os = "macos")]
        let _ = wv.with_webview(move |platform| unsafe {
            use crate::mac::*;
            let view = platform.inner() as id;
            if view == nil {
                return;
            }
            let parent: id = msg_send![view, superview];
            if parent == nil {
                return;
            }
            // NSWindowAbove = 1, relativeTo nil = above every sibling. No
            // removeFromSuperview first: it would take the keyboard away.
            let _: () = msg_send![parent, addSubview: view, positioned: 1isize, relativeTo: nil];
        });
        #[cfg(target_os = "windows")]
        crate::browser_win::raise(&wv)?;
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        crate::browser_linux::raise(&wv)?;
        Ok(())
    })
}

/// Elenca le WKWebView di pane browser vive ADESSO, per contextId.
///
/// La verità è `Manager::webviews()`, non un registro nostro: un registro può
/// divergere, la lista del runtime no. Sola lettura.
///
/// Serve a due cose. La prima è diagnostica e mancava del tutto: fino al
/// 2026-07-29 non c'era modo di sapere quante webview fossero vive senza
/// `footprint` sui processi da un terminale — e la risposta, quel giorno, era 65
/// contro le 4 attive. La seconda è la riconciliazione: il client tiene un
/// roster in `localStorage` (`lib/shell/nativeBrowserRoster.ts`) che copre tutto
/// ciò che ha aperto lui, ma non sopravvive a una pulizia dei dati del sito né
/// a un crash a metà apertura. Questa lista sì, perché non è una nostra copia.
// ENGINES: wkwebview, webview2, webkitgtk - portable: reads the tauri webview map.
#[tauri::command]
pub(crate) fn browser_list(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    no_abort("browser_list", move || {
        use tauri::Manager;
        // Deduplicato: una pane la cui etichetta è stata BRUCIATA (vedi
        // `burn_pane_label`) lascia dietro di sé una webview morta registrata
        // sotto la generazione vecchia, e quella e la nuova risalgono allo
        // stesso id. Elencarlo due volte direbbe «due pane» dove ce n'è una.
        let mut ids: Vec<String> = app
            .webviews()
            .keys()
            .filter_map(|label| pane_id_from_label(label).map(str::to_string))
            .collect();
        ids.sort();
        ids.dedup();
        Ok(ids)
    })
}

/// Destroy a browser pane's native webview.
///
/// `host_window`: "close it only if it is still in this window". A surface that
/// lets go of a view sends it (the client's deferred close after an unmount),
/// because by the time that close runs another window may have taken the view
/// over (`browser_open` reparents a live view into the window that asks for
/// it: a pop-out taking a page from `main`). Closing it then would kill the
/// page the other window is showing. Absent = close unconditionally, which is
/// what a real close of a tab, an agent, or an older client asks for.
// ENGINES: wkwebview, webview2, webkitgtk - portable: tauri close plus label bookkeeping, no per-engine branch.
#[tauri::command]
pub(crate) fn browser_close(app: tauri::AppHandle, id: String, host_window: Option<String>) -> Result<(), String> {
    no_abort("browser_close", move || {
        use tauri::Manager;
        let host = app
            .get_webview(&browser_label(&id))
            .map(|wv| wv.window().label().to_string());
        if !close_is_for_this_host(host.as_deref(), host_window.as_deref()) {
            eprintln!(
                "[browser_close] {id}: kept, it moved to {} (close asked by {})",
                host.as_deref().unwrap_or("?"),
                host_window.as_deref().unwrap_or("?"),
            );
            return Ok(());
        }
        browser_close_inner(app, id)
    })
}

/// Whether a close may destroy the view. Only a conditional close (`asked_by`
/// set) can be refused, and only when the view lives in a different window.
/// No view at all: let the close run, it is a no-op that still does the
/// bookkeeping.
pub(crate) fn close_is_for_this_host(view_host: Option<&str>, asked_by: Option<&str>) -> bool {
    match (view_host, asked_by) {
        (Some(host), Some(asker)) => host == asker,
        _ => true,
    }
}

/// Chiede alla WKWebView di una pane di smontarsi per davvero. `false` = qui non
/// si puo', tocca al ripiego.
///
/// IL PID SI LEGGE PRIMA. Dopo `_close` il WebContent muore, e con lui la
/// possibilita' di sapere quale processo era: il numero nel log e' quello da
/// guardare per vedere sparire il processo (~1,25 s), altrimenti la riga direbbe
/// soltanto che ci abbiamo provato.
///
/// IL THREAD. `with_webview` esegue la closure sul MAIN THREAD. Un comando
/// `#[tauri::command]` sincrono e' gia' sul main thread, quindi la closure gira
/// inline; da qualunque altro thread il messaggio va in coda, e la coda conserva
/// l'ordine. In tutti e due i casi il `close()` che segue arriva dopo, che e'
/// l'ordine che vogliamo.
///
/// Il giro passa dal dispatcher di wry come ogni altro passo della chiusura,
/// quindi ha il suo `no_abort`: col mutex avvelenato panica qui e non dentro
/// l'FFI. Se il dispatch non atterra si risponde `false` e il chiamante prova il
/// ripiego (che passa dallo stesso dispatcher, quindi probabilmente fallira'
/// anche lui: nessuno dei due passi si porta via l'altro).
#[cfg(target_os = "macos")]
pub(crate) fn free_native_webview(wv: &tauri::Webview, label: &str) -> bool {
    if !wkwebview_can_close() {
        return false;
    }
    let label = label.to_string();
    no_abort("browser_close/_close", || {
        wv.with_webview(move |platform| {
            let view = platform.inner() as *mut crate::mac::Object;
            let pid = unsafe { web_process_identifier(view) };
            if unsafe { close_web_view(view) } {
                eprintln!("[browser_close] {label}: _close chiamata, WebContent pid {pid}");
            } else {
                eprintln!("[browser_close] {label}: _close assente sull'istanza, resta il ripiego");
            }
        })
        .map_err(|e| e.to_string())
    })
    .is_ok()
}

/// Su Windows e Linux la webview non e' una WKWebView e il `retain` di wry non
/// c'e': la chiusura resta quella di prima, ripiego compreso.
#[cfg(not(target_os = "macos"))]
pub(crate) fn free_native_webview(_wv: &tauri::Webview, _label: &str) -> bool {
    false
}

/// Svuota una pane browser e dimentica tutto quello che la riguardava.
///
/// È il corpo comune di tre percorsi che vogliono la stessa cosa e per ragioni
/// diverse: la chiusura esplicita (`browser_close_inner`), la finestra che se ne
/// va portandosi via le figlie (`evict_panes_of_window`) e il reclamo che non
/// trova più nessuno a rivendicare la pane (`browser_claim`). Averlo scritto in
/// un posto solo è ciò che impedisce a uno dei tre di dimenticare un pezzo:
/// finché era copiato, «svuotare» voleva dire cose diverse a seconda di chi
/// chiedeva.
///
/// Ogni passo che tocca il dispatcher di wry ha il suo `no_abort`, non uno solo
/// attorno a tutto: col mutex avvelenato panicava già `navigate()`, la prima
/// riga, e il `?` che seguiva portava fuori dalla funzione prima della chiusura
/// E prima della pulizia delle cache. Isolati, un passo morto non si porta via i
/// successivi.
///
/// I due interruttori dicono quanto lontano spingersi, e nessuno dei due è
/// gratis:
///
/// * `close` = distruggere anche il guscio. Lo vuole chi chiude una pane per
///   davvero. NON lo vuole chi sta reagendo alla chiusura della finestra ospite:
///   lì la view la smonta comunque la finestra, e chiedere la `close()` mentre
///   il runtime sta già smontando aggiunge un messaggio al dispatcher senza
///   liberare un byte in più.
/// * `purge_cache` = restituire al disco la NetworkCache dello store. Di norma
///   lo chiede il client alla morte della pane
///   (`client/src/components/Layout/hooks/usePaneLifecycle.ts`), quindi la
///   chiusura esplicita lo lascia a lui e non lo rifà. Lo accendono i percorsi
///   dove il client non arriva: una finestra chiusa non ha più una UI che possa
///   chiamare niente, e una pane orfana per definizione non ha più nessuno.
pub(crate) fn browser_evict_pane(app: &tauri::AppHandle, id: &str, close: bool, purge_cache: bool) {
    use tauri::Manager;
    // A reload closes the views and nobody is left to end their hold.
    crate::browser_background::let_go(app, id);
    let label = browser_label(id);
    // LA CACHE SI SVUOTA PRIMA DELLA CHIUSURA, non dopo. Su macOS l'ordine e'
    // indifferente, perche' li' lo store si riapre per identifier anche a pane
    // morta; fuori da macOS l'unica strada per lo store passa dalla vista (vedi
    // `browser_purge_cache`), quindi dopo la `close()` non c'e' piu' nessuno a
    // cui chiederlo e il comando e' un no-op muto.
    //
    // Non e' un'ipotesi: il reclamo di `browser_claim` chiude le pane orfane
    // proprio con `close` e `purge_cache` insieme, ed e' la strada che recupera
    // lo spazio delle pane che nessuna interfaccia disegna piu'.
    if purge_cache {
        let _ = browser_purge_cache(app.clone(), id.to_string());
    }
    if let Some(wv) = app.get_webview(&label) {
        // BEFORE any teardown, never after: a WKWebView that deallocates while a
        // KVO registration is still on it raises, and the raise happens inside
        // AppKit where we cannot catch it. It goes ahead of `free_native_webview`
        // because that is the call that tears the view down (`_close`), and the
        // pointer→pane map this reads is only cleared further down, so the order
        // here is load-bearing on both ends.
        #[cfg(target_os = "macos")]
        remove_nav_state_observer(id);
        #[cfg(target_os = "macos")]
        crate::browser_audio::unwatch(id);
        // SMONTA PRIMA DI CHIUDERE. `close()` da solo non libera il processo
        // WebContent: wry non dealloca mai la WKWebView. `impl Drop for
        // InnerWebView` (wry 0.55.1, `src/wkwebview/mod.rs:1413`) chiama
        // `self.webview.retain()` per aggirare un use-after-free, quindi
        // l'oggetto ObjC sopravvive alla chiusura per sempre e con lui il suo
        // processo. Il `retain` c'e' ancora in 0.56.0 e su dev: alzare wry non
        // serve, e infatti non lo alziamo.
        //
        // Qui c'era scritto che il guscio non si puo' liberare e che non c'e'
        // fix a monte da prendere. La seconda meta' resta vera, la prima no:
        // `-[WKWebView _close]` libera anche il guscio senza toccare wry. Il
        // processo WebContent muore in ~1,25 s dalla chiamata, chiamarla due
        // volte non crasha, e non crasha nemmeno il `removeFromSuperview()` +
        // `retain()` che wry fa subito dopo nel suo `Drop`. Falsificata su un
        // banco Swift separato prima di metterla qui (vedi `close_web_view`).
        // La misura da cui si parte: 15 WebView vive per 9,7 GB di footprint.
        //
        // IL RIPIEGO E' IL COMPORTAMENTO DI PRIMA, non un'aggiunta. `_close` e'
        // SPI: se un aggiornamento di WebKit la togliesse, si torna alla
        // navigazione ad `about:blank`, che smonta documento, DOM e heap JS ma
        // lascia in piedi il processo. Misurato il 2026-07-29 sull'app viva:
        // 4 pane chiuse tenevano 2,1 GB di footprint, di cui 1,6 in un solo
        // processo, con una pane sola davvero aperta e lo swap al 95%.
        //
        // In un caso o nell'altro il messaggio parte prima della chiusura,
        // perche' vanno in coda sul main thread nell'ordine in cui li mandiamo,
        // e WebKit porta a termine il lavoro anche su una view staccata dalla
        // sua superview (e' la stessa proprieta' su cui contavano le pane
        // nascoste).
        if !free_native_webview(&wv, &label) {
            if let Ok(blank) = "about:blank".parse::<tauri::Url>() {
                let _ = no_abort("browser_evict_pane/navigate", || {
                    wv.navigate(blank).map_err(|e| e.to_string())
                });
            }
        }
        // La pane non esiste più: l'appunto sulla sua URL nemmeno, o una pane
        // nuova con lo stesso id erediterebbe la posizione della vecchia.
        forget_pane_url(&label);
        // Stessa ragione, sull'altro registro: il pid del suo WebContent non
        // descrive piu' niente di aperto. Lasciarlo dentro faceva comparire la
        // pane chiusa accanto alle vive nella lista per-scheda, perche' il
        // filtro a valle guarda solo se il pid e' vivo e col `retain` lo e'
        // sempre. La voce si toglie qui e non nella closure di `with_webview`:
        // quella e' best effort e puo' non atterrare, questa riga atterra
        // sempre. Riscriverla non puo': `refresh_webview_content_pids` visita
        // solo `app.webviews()`, dove questa etichetta sta per non esserci piu'.
        #[cfg(target_os = "macos")]
        forget_webview_content_pid(&label);
        if close {
            let _ = no_abort("browser_evict_pane/close", || {
                wv.close().map_err(|e| e.to_string())
            });
        }
    }
    // Drop the cache entries so a re-opened pane on the same id re-applies move + mask.
    if let Ok(mut g) = browser_bounds_cache().lock() {
        g.remove(id);
    }
    #[cfg(target_os = "macos")]
    if let Ok(mut g) = browser_corner_cache().lock() {
        g.remove(id);
    }
    // Unmap the dead WKWebView pointer (by pane value — the pointer itself is
    // gone with the close) and drop any queued failures nobody will drain.
    #[cfg(target_os = "macos")]
    if let Ok(mut g) = nav_pane_by_webview().lock() {
        g.retain(|_, v| v != id);
    }
    if let Ok(mut v) = NAV_ERROR_EVENTS.lock() {
        v.retain(|e| e.pane_id != id);
    }
    // A tab nobody will ever open now that the pane asking for it is gone.
    if let Ok(mut v) = NEW_TAB_REQUESTS.lock() {
        v.retain(|e| e.pane_id != id);
    }
    if let Ok(mut v) = NAV_STATE_EVENTS.lock() {
        v.retain(|e| e.pane_id != id);
    }
    crate::browser_audio::forget(id);
    // Symmetric with NAV_ERROR_EVENTS: drop queued download events nobody
    // will drain (browser_take_download_events only ever polls live ids).
    if let Ok(mut v) = DOWNLOAD_EVENTS.lock() {
        v.retain(|e| e.pane_id != id);
    }
}

/// Svuota le pane browser ospitate da `window_label`, PRIMA che la finestra se
/// ne vada.
///
/// Il momento è tutto. Su `Destroyed` le figlie non sono più raggiungibili:
/// l'evento arriva quando lo smontaggio è già finito, `app.webviews()` non le
/// elenca più e non c'è più nessuno a cui chiedere niente. Su `CloseRequested`
/// la finestra è ancora intera, quindi la webview c'è ancora ed è ancora
/// nominabile.
///
/// Qui c'era scritto che dopo resta comunque un guscio ObjC vuoto, perché wry
/// non lo dealloca mai. Non è più così: `browser_evict_pane` passa da
/// `-[WKWebView _close]`, quindi anche questa strada congeda il processo
/// WebContent invece di lasciarne uno vivo per finestra chiusa.
///
/// Non chiediamo la `close()`: la view la distrugge la finestra un istante
/// dopo, e quel messaggio in più al dispatcher non libererebbe un byte.
pub(crate) fn evict_panes_of_window(app: &tauri::AppHandle, window_label: &str) {
    use tauri::Manager;
    let _ = no_abort("evict_panes_of_window", || {
        let ids: Vec<String> = app
            .webviews()
            .into_iter()
            .filter(|(_, wv)| wv.window().label() == window_label)
            .filter_map(|(label, _)| pane_id_from_label(&label).map(str::to_string))
            .collect();
        for id in ids {
            eprintln!("[browser] finestra {window_label} in chiusura: svuoto la pane {id}");
            browser_evict_pane(app, &id, false, true);
        }
        Ok(())
    });
}

/// Chiude la vista di una pane e dice la VERITÀ su com'è andata.
///
/// L'esito è `Err` quando l'etichetta è ancora registrata alla fine, cioè
/// quando la vista NON è morta: `Webview::close()` toglie l'etichetta dal
/// manager in modo sincrono (è la distruzione dell'NSView a essere asincrona),
/// quindi trovarla ancora lì significa che la chiusura non è mai atterrata. In
/// quel caso l'etichetta si brucia, così la prossima `browser_open` sullo stesso
/// id crea una vista nuova invece di riusare quella morta.
pub(crate) fn browser_close_inner(app: tauri::AppHandle, id: String) -> Result<(), String> {
    use tauri::Manager;
    // WHO HOSTED IT, ASKED WHILE THERE IS STILL SOMEBODY TO ASK. After the
    // eviction the pane's label is gone from the manager, so the window it
    // belonged to is no longer nameable from the id: the keyboard handover
    // below would have nowhere to send the focus.
    #[cfg(not(target_os = "macos"))]
    let host_of_pane = app
        .get_webview(&browser_label(&id))
        .map(|wv| wv.window().label().to_string());
    // `purge_cache: false` di proposito: qui la cache la svuota il client, che
    // chiama `browser_purge_cache` per conto suo alla morte della pane.
    browser_evict_pane(&app, &id, true, false);
    // AND THE KEYBOARD COMES BACK, which nothing did when the pane died.
    //
    // The twin of the handover in `browser_open_inner`, on the other end of the
    // pane's life. On Windows the pane is a native WebView2 child that holds the
    // window's focus while it lives; destroying it leaves the focus on NO window
    // at all - `GetGUIThreadInfo().hwndFocus` reads 0x0 - and nothing in the
    // system moves it back, so the client's `window` keydown listeners never
    // fire again and every shortcut is inert until the user clicks the window.
    //
    // Measured on the real machine on 2026-09-08 (card cd040754) against the
    // installed 2.2.287: Ctrl+K changed 55.3% of the window in the arm where no
    // restored pane had to be closed, and 0% in the arm where the run had just
    // closed one. Same build, same window, minutes apart.
    //
    // Only the explicit close, which is the one a person asks for. The window
    // teardown path (`evict_panes_of_window`) is deliberately not here: there
    // the host window is on its way out and there is no interface left to hand
    // anything to.
    #[cfg(not(target_os = "macos"))]
    if let Some(ui) = host_of_pane.as_deref().and_then(|l| app.get_webview(l)) {
        if let Err(e) = ui.set_focus() {
            eprintln!("[browser_close] {id}: keyboard not returned to the client: {e}");
        }
    }
    // La vista è ancora registrata? Allora non è morta.
    let label = browser_label(&id);
    let survivor = app.get_webview(&label);
    if let Some(dead) = &survivor {
        // ULTIMA CHIAMATA PRIMA DI PERDERE L'INDIRIZZO. `close_verdict` sta per
        // bruciare l'etichetta, e da quel momento `browser_label(id)` ne indica
        // un'altra: questa vista resta appesa al manager senza che nessuno possa
        // piu' nominarla. Era una perdita permanente per costruzione, non un
        // caso sfortunato. Il suo WebContent lo si puo' ancora congedare, ed e'
        // adesso o mai piu'.
        //
        // Che sia il secondo `_close` sulla stessa vista non e' un problema: la
        // chiamata e' idempotente, provata due volte di fila sul banco. Nel caso
        // tipico (mutex avvelenato) fallira' come il primo, perche' passa dallo
        // stesso dispatcher; se invece a fallire era stato solo `close()`, qui
        // si recupera un processo intero.
        let _ = free_native_webview(dead, &label);
    }
    close_verdict(&id, survivor.is_some())
}

/// Il verdetto della chiusura, separato dal guscio per poterlo provare.
///
/// `still_registered` è `app.get_webview(&browser_label(id)).is_some()` dopo il
/// tentativo. Vero = la vista è sopravvissuta: si brucia la sua etichetta (così
/// il ramo di riuso di `browser_open` non la ritrova più) e si dichiara il
/// fallimento, invece di mentire con un `Ok` che manda il client a riaprire
/// sopra un morto.
pub(crate) fn close_verdict(id: &str, still_registered: bool) -> Result<(), String> {
    if !still_registered {
        return Ok(());
    }
    let gen = burn_pane_label(id);
    eprintln!("[browser_close] {id}: la vista ha rifiutato di chiudersi, etichetta bruciata (gen {gen})");
    Err(format!("browser_close: pane {id} refused to close"))
}

// ── Reclamo delle pane browser ───────────────────────────────────────────────
//
// Chiudere le pane quando la finestra se ne va copre il caso pulito. Non copre
// quello sporco, che è il solo che conta per il footprint: una UI ricaricata,
// una griglia rifatta, un crash del documento a metà smontaggio lasciano
// webview che nessuna interfaccia disegna più. Sono invisibili per definizione,
// quindi nessun bottone potrà mai chiuderle.
//
// L'inversione è questa: invece di chiedere a noi chi è morto, chiediamo ai vivi
// chi è loro. Ogni UI viva manda periodicamente l'elenco dei contextId che sta
// disegnando; una vista che nessun elenco fresco nomina, e che nessuno ha
// nominato per tutta la grazia, non ha più un padrone.
//
// L'orologio è il battito del client, non un timer in Rust. Un timer nostro
// girerebbe anche a UI morta o congelata, cioè proprio quando ogni pane sembra
// non reclamata: batterebbe più forte esattamente nel momento in cui sbaglia di
// più. Il battito, invece, non arriva quando non c'è nessuno a battere, e allora
// non si chiude niente.

/// Quello che una finestra ha detto di suo, e quando.
#[derive(Clone)]
pub(crate) struct WindowClaim {
    pub(crate) seen_ms: u64,
    pub(crate) ids: std::collections::HashSet<String>,
}

/// Una vista browser viva ADESSO, come la vede il verdetto.
///
/// `host` è la finestra che la ospita e `host_alive` dice se quella finestra
/// esiste ancora: sono due cose diverse, e la seconda è il caso in cui un
/// pop-out se n'è andato lasciandosi dietro la figlia.
pub(crate) struct LiveView {
    pub(crate) id: String,
    pub(crate) host: String,
    pub(crate) host_alive: bool,
}

/// label della finestra → il suo ultimo reclamo. Le finestre morte si tolgono a
/// ogni battito: un reclamo fossile terrebbe in vita per sempre le pane che
/// nominava.
pub(crate) static BROWSER_CLAIMS: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<String, WindowClaim>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

/// id della pane → l'ultimo istante in cui qualcuno l'ha rivendicata, o il primo
/// avvistamento se non è mai successo.
///
/// Serve a dare una grazia a chi nasce, e nasce sempre non reclamato: fra la
/// `browser_open` e il battito che la nomina passa un giro, e senza questa
/// mappa il primo battito utile chiuderebbe la pane appena aperta.
pub(crate) static BROWSER_UNCLAIMED_SINCE: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<String, u64>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

/// Quanto vale un reclamo prima di diventare carta straccia. Il client batte
/// molto più spesso: un reclamo stantio non è «una UI in ritardo», è una UI che
/// non c'è più.
pub(crate) const CLAIM_FRESH_MS: u64 = 45_000;

/// Quanto tempo una pane può restare non reclamata prima di essere considerata
/// orfana. Copre il giro fra l'apertura e il primo battito che la nomina, e i
/// rimontaggi in cui la griglia si rifà da capo.
pub(crate) const CLAIM_GRACE_MS: u64 = 60_000;

/// Quali viste non ha più nessuno. Separata dal guscio Tauri per poterla
/// provare: la DECISIONE è il pezzo che può fare danno, la chiamata a WebKit no.
///
/// Le regole, in quest'ordine, e ognuna esiste per un caso che è già successo:
///
/// 1. Nominata da un reclamo FRESCO di una finestra QUALSIASI: intoccabile. Non
///    si guarda quale, perché `browser_open` ricade su `main` quando l'etichetta
///    della finestra è sconosciuta: una pane disegnata da un pop-out può essere
///    ospitata da `main`, e chiedere che a rivendicarla sia proprio l'ospite la
///    condannerebbe.
/// 2. Ospite sparito: orfana. Nessuna UI potrà mai più nominarla, e non c'è
///    finestra da cui chiuderla.
/// 3. Ospite vivo ma SENZA un reclamo fresco: intoccabile. È il caso del boot,
///    ed è la regressione da non fare: una finestra che si sta ancora aprendo ha
///    già le sue pane e non ha ancora una UI che possa battere. Silenzio non
///    vuol dire abbandono, vuol dire «non lo so ancora».
/// 4. Ospite con un reclamo fresco che NON la nomina: è il solo caso in cui il
///    silenzio è una risposta, perché quella UI ha parlato e non l'ha detta sua.
///    Anche qui però si aspetta la grazia, e un id mai visto prima resta
///    intoccabile: senza un istante da cui contare non c'è niente da scadere.
///
/// Corollario che vale la pena dire: se NESSUN reclamo è fresco, le uniche viste
/// che escono sono quelle senza ospite (regola 2), perché la 3 ferma tutte le
/// altre. E nel comando quel caso non si dà comunque, visto che chi chiama
/// registra il proprio reclamo prima di far girare le regole.
pub(crate) fn orphan_views(
    live: &[LiveView],
    claims: &std::collections::HashMap<String, WindowClaim>,
    unclaimed_since: &std::collections::HashMap<String, u64>,
    now_ms: u64,
    fresh_ms: u64,
    grace_ms: u64,
) -> Vec<String> {
    let is_fresh = |c: &WindowClaim| now_ms.saturating_sub(c.seen_ms) <= fresh_ms;
    let mut out: Vec<String> = Vec::new();
    // Due etichette possono risalire allo stesso id (una generazione bruciata
    // più la viva): `browser_evict_pane` ne indirizza una sola, quindi contarlo
    // due volte gonfierebbe soltanto il risultato.
    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for v in live {
        if claims.values().any(|c| is_fresh(c) && c.ids.contains(&v.id)) {
            continue;
        }
        let orphan = if !v.host_alive {
            true
        } else {
            match claims.get(&v.host) {
                Some(c) if is_fresh(c) => match unclaimed_since.get(&v.id) {
                    Some(&since) => now_ms.saturating_sub(since) > grace_ms,
                    None => false,
                },
                _ => false,
            }
        };
        if orphan && seen.insert(v.id.as_str()) {
            out.push(v.id.clone());
        }
    }
    out
}

/// Il battito di una UI viva: «queste pane browser sono mie».
///
/// Registra il reclamo di `window`, poi passa in rassegna le viste vive e chiude
/// quelle che non ha più nessuno (vedi `orphan_views` per le regole). Ritorna
/// quante ne ha chiuse, che è anche il solo modo che il client ha di accorgersi
/// che sta perdendo pane senza volerlo.
///
/// La chiusura qui è quella piena: guscio incluso e cache restituita al disco.
/// A differenza della chiusura esplicita, non c'è un client a valle che possa
/// fare il resto per conto suo. Se ci fosse, la pane non sarebbe orfana.
// ENGINES: wkwebview, webview2, webkitgtk - portable: Rust side bookkeeping only, it calls no engine.
#[tauri::command]
pub(crate) fn browser_claim(app: tauri::AppHandle, window: String, ids: Vec<String>) -> Result<usize, String> {
    no_abort("browser_claim", move || {
        use tauri::Manager;
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let windows: std::collections::HashSet<String> = app.windows().into_keys().collect();

        let claims = {
            let mut g = BROWSER_CLAIMS.lock().unwrap_or_else(|e| e.into_inner());
            g.insert(
                window.clone(),
                WindowClaim { seen_ms: now_ms, ids: ids.into_iter().collect() },
            );
            // Le finestre morte non rivendicano più niente. L'eccezione è chi ha
            // appena chiamato: un'etichetta che non risulta fra le finestre è
            // strana, ma buttarne via il reclamo significherebbe orfanare le pane
            // di chi sta parlando proprio ADESSO, ed è il danno peggiore fra i
            // due.
            g.retain(|label, _| windows.contains(label) || label == &window);
            g.clone()
        };

        // La verità su chi è vivo è `Manager::webviews()`, non un registro
        // nostro: stessa ragione di `browser_list`, un registro può divergere e
        // il runtime no.
        let live: Vec<LiveView> = app
            .webviews()
            .into_iter()
            .filter_map(|(label, wv)| {
                let id = pane_id_from_label(&label)?.to_string();
                let host = wv.window().label().to_string();
                let host_alive = windows.contains(&host);
                Some(LiveView { id, host, host_alive })
            })
            .collect();

        let unclaimed_since = {
            let mut g = BROWSER_UNCLAIMED_SINCE.lock().unwrap_or_else(|e| e.into_inner());
            let live_ids: std::collections::HashSet<&str> =
                live.iter().map(|v| v.id.as_str()).collect();
            // Le pane che non ci sono più non hanno una scadenza da tenere: se
            // un id tornasse, tornerebbe con la sua grazia intera invece che con
            // quella consumata da una vita precedente.
            g.retain(|id, _| live_ids.contains(id.as_str()));
            for v in &live {
                let claimed = claims
                    .values()
                    .any(|c| now_ms.saturating_sub(c.seen_ms) <= CLAIM_FRESH_MS && c.ids.contains(&v.id));
                if claimed {
                    g.insert(v.id.clone(), now_ms);
                } else {
                    g.entry(v.id.clone()).or_insert(now_ms);
                }
            }
            g.clone()
        };

        let orphans = orphan_views(
            &live,
            &claims,
            &unclaimed_since,
            now_ms,
            CLAIM_FRESH_MS,
            CLAIM_GRACE_MS,
        );
        for id in &orphans {
            let host = live
                .iter()
                .find(|v| &v.id == id)
                .map(|v| v.host.as_str())
                .unwrap_or("?");
            eprintln!("[browser_claim] pane {id} (ospite {host}) non la rivendica nessuno: chiusa");
            browser_evict_pane(&app, id, true, true);
            BROWSER_UNCLAIMED_SINCE
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(id);
        }
        Ok(orphans.len())
    })
}

/// Run `js` in a webview and return its result stringified — the read-side agent
/// primitive (extract / read DOM / get url+title) for the native browser pane,
/// the part `webview.eval()` can't do (it's fire-and-forget; good for click/fill/
/// scroll, but discards return values, and the external pane origin has no Tauri
/// IPC to call back through). So we drop to the WKWebView and call
/// `evaluateJavaScript:completionHandler:` directly, bridging the async handler
/// back to this synchronous command over a one-shot channel. MUST be invoked off
/// the main thread (Tauri commands are — the handler runs ON main, we block a
/// worker on `rx`). macOS only; Win/Linux need WebView2/WebKitGTK equivalents.
#[cfg(target_os = "macos")]
pub(crate) fn eval_js_blocking(wv: &tauri::Webview, js: String, preserve_focus: bool) -> Result<String, String> {
    use std::sync::mpsc;
    use std::time::Duration;
    let (tx, rx) = mpsc::channel::<Result<String, String>>();
    wv.with_webview(move |platform| {
        use crate::mac::*;
        unsafe fn id_to_string(obj: *mut objc2::runtime::AnyObject) -> String {
            use crate::mac::*;
            use std::ffi::CStr;
            use std::os::raw::c_char;
            if obj == nil {
                return String::new();
            }
            // `description` is defined on every NSObject and returns an NSString; for an
            // NSString it IS the string, so this stringifies ANY JS result type safely.
            let desc: *mut objc2::runtime::AnyObject = msg_send![obj, description];
            let c: *const c_char = msg_send![desc, UTF8String];
            if c.is_null() { String::new() } else { CStr::from_ptr(c).to_string_lossy().into_owned() }
        }
        unsafe {
            let wk = platform.inner() as id; // WKWebView
            // Focus-neutral eval. Agent actions (ACT_FN fill/type/press) call
            // `el.focus()` on a page field, which makes THIS pane's WKWebView the
            // window first-responder — yanking OS key focus off wherever the user was
            // typing (e.g. a chat input in the main webview). When the caller asks to
            // preserve focus, snapshot the window's first-responder BEFORE the JS runs
            // and restore it in the completion handler if the eval grabbed it. Read
            // polls don't set the flag, so the constant title/url poll pays nothing.
            // Pointers captured as usize (Copy/Send) for the completion block.
            let (win_u, saved_fr_u): (usize, usize) = if preserve_focus {
                let w: id = msg_send![wk, window];
                let fr: id = if w != nil { msg_send![w, firstResponder] } else { nil };
                (w as usize, fr as usize)
            } else {
                (0, 0)
            };
            // callAsyncJavaScript: (macOS 11+) treats the string as an async function
            // BODY and AWAITS a returned Promise — the fix for async IIFEs / top-level
            // await that the old evaluateJavaScript: returned as an "unsupported type"
            // Promise. We wrap the caller's expression as `return await (...)`: `await`
            // on a plain value is a no-op, so every existing synchronous caller (all the
            // JSON.stringify(...) shared fns) round-trips the identical string, while an
            // async expression now resolves before marshalling. pageWorld matches the
            // old default so CONSOLE_PROXY_JS's window.__topicsConsole stays readable
            // (defaultClientWorld would hide it). NOTE: a multi-STATEMENT free-form
            // browser_eval (e.g. `let x=1; x`) must carry its own `return`; agents send
            // a single expression or an async IIFE, both of which wrap cleanly.
            let body = format!("return await ({});", js);
            let nsjs_ns = nsstring(&body);
            let nsjs: id = objc2::rc::Retained::as_ptr(&nsjs_ns) as id;
            // Empty arguments dict (nil asserts on some SDKs); page-world content world.
            let args: id = msg_send![class!(NSDictionary), dictionary];
            let world: id = msg_send![class!(WKContentWorld), pageWorld];
            let tx2 = tx.clone();
            let handler = block2::RcBlock::new(move |result: id, error: id| {
                // Restore the pre-eval first-responder if the JS grabbed it onto this
                // pane (an agent action focused a field). No-op when focus didn't move
                // or when the user was already in this pane (saved == current).
                if win_u != 0 && saved_fr_u != 0 {
                    let w = win_u as id;
                    let now_fr: id = msg_send![w, firstResponder];
                    if now_fr as usize != saved_fr_u {
                        let _: () = msg_send![w, makeFirstResponder: saved_fr_u as id];
                    }
                }
                let out = if error != nil { Err(id_to_string(error)) } else { Ok(id_to_string(result)) };
                let _ = tx2.send(out);
            });
            let _: () = msg_send![wk,
                callAsyncJavaScript: nsjs,
                arguments: args,
                inFrame: nil,
                inContentWorld: world,
                completionHandler: &*handler];
        }
    })
    .map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(8))
        .map_err(|_| "eval timeout".to_string())?
}

/// Evaluate JS in a browser pane and return the stringified result. Read-side
/// agent primitive for the native pane (extract DOM text, current url/title, any
/// `JSON.stringify(...)` payload). The action ops (click/fill/scroll) go through
/// `webview.eval()` which doesn't need a return value.
///
/// MUST be `async`: `eval_js_blocking` blocks the calling thread until the
/// WKWebView completion handler runs ON THE MAIN THREAD. A sync command runs ON
/// main, so it would block main waiting for main → deadlock (8s timeout every
/// poll tick = a frozen app). As `async` Tauri drives it off-main; we further
/// hop to the blocking pool via `spawn_blocking` so we never stall an async
/// runtime worker, leaving main free to service the completion handler.
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: WKWebView inline, then browser_win and browser_linux.
#[tauri::command]
pub(crate) async fn browser_eval_js(app: tauri::AppHandle, id: String, js: String, preserve_focus: Option<bool>) -> Result<String, String> {
    let label = agent_webview_label(&id);
    let preserve_focus = preserve_focus.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let wv = app
            .get_webview(&label)
            .ok_or_else(|| "no such browser pane".to_string())?;
        #[cfg(target_os = "macos")]
        {
            return eval_js_blocking(&wv, js, preserve_focus);
        }
        #[cfg(target_os = "windows")]
        {
            return crate::browser_win::eval_js_blocking(&wv, js, preserve_focus);
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            return crate::browser_linux::eval_js_blocking(&wv, js, preserve_focus);
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The novel/risky part of screenshotting, isolated so it's unit-testable headless
/// (no webview/app/run-loop): an `NSImage*` → base64 PNG string via
/// `CGImageForProposedRect → NSBitmapImageRep → representationUsingType:4 (PNG) →
/// base64EncodedStringWithOptions`. SAFETY: `img` must be a valid NSImage id.
#[cfg(target_os = "macos")]
pub(crate) unsafe fn nsimage_to_png_base64(img: *mut objc2::runtime::AnyObject) -> Result<String, String> {
    use crate::mac::*;
    use std::ffi::CStr;
    use std::os::raw::c_char;
    if img == nil {
        return Err("nil NSImage".to_string());
    }
    // NSImage → CGImage → NSBitmapImageRep → PNG NSData → base64 NSString.
    let null_rect: *const objc2_foundation::NSRect = std::ptr::null();
    let cg: id = msg_send![img, CGImageForProposedRect: null_rect, context: nil, hints: nil];
    if cg == nil {
        return Err("no CGImage".to_string());
    }
    let rep: id = msg_send![class!(NSBitmapImageRep), alloc];
    let rep: id = msg_send![rep, initWithCGImage: cg];
    if rep == nil {
        return Err("no NSBitmapImageRep".to_string());
    }
    let props: id = msg_send![class!(NSDictionary), dictionary];
    // NSBitmapImageFileTypePNG = 4
    let png: id = msg_send![rep, representationUsingType: 4u64, properties: props];
    if png == nil {
        return Err("no PNG data".to_string());
    }
    let b64: id = msg_send![png, base64EncodedStringWithOptions: 0u64];
    let c: *const c_char = msg_send![b64, UTF8String];
    if c.is_null() {
        return Err("no base64".to_string());
    }
    Ok(CStr::from_ptr(c).to_string_lossy().into_owned())
}

/// Capture the pane as a base64 PNG via WKWebView `takeSnapshotWithConfiguration:`
/// (async completion handler → channel, same off-main pattern as eval). Feeds the
/// agent's `browser_screenshot` op on the native pane. macOS only.
#[cfg(target_os = "macos")]
pub(crate) fn screenshot_blocking(wv: &tauri::Webview) -> Result<String, String> {
    use std::sync::mpsc;
    use std::time::Duration;
    let (tx, rx) = mpsc::channel::<Result<String, String>>();
    wv.with_webview(move |platform| {
        use crate::mac::*;
        unsafe {
            let wk = platform.inner() as id;
            let cfg: id = msg_send![class!(WKSnapshotConfiguration), new];
            let tx2 = tx.clone();
            let handler = block2::RcBlock::new(move |img: id, err: id| {
                let out: Result<String, String> = if err != nil {
                    Err("takeSnapshot failed".to_string())
                } else {
                    nsimage_to_png_base64(img)
                };
                let _ = tx2.send(out);
            });
            let _: () = msg_send![wk, takeSnapshotWithConfiguration: cfg, completionHandler: &*handler];
        }
    })
    .map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(10))
        .map_err(|_| "screenshot timeout".to_string())?
}

/// Screenshot the pane → base64 PNG. Async (off-main) for the same reason as
/// browser_eval_js — the completion handler runs on the main thread.
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: WKWebView inline, then browser_win and browser_linux.
#[tauri::command]
pub(crate) async fn browser_screenshot(app: tauri::AppHandle, id: String) -> Result<String, String> {
    let label = agent_webview_label(&id);
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let wv = app
            .get_webview(&label)
            .ok_or_else(|| "no such browser pane".to_string())?;
        #[cfg(target_os = "macos")]
        {
            return screenshot_blocking(&wv);
        }
        #[cfg(target_os = "windows")]
        {
            return crate::browser_win::screenshot_blocking(&wv);
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            return crate::browser_linux::screenshot_blocking(&wv);
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Fire-and-forget JS in a pane (no return value) — the ACTION side: zoom via
/// `document.body.style.zoom`, `window.find(...)`, click/fill/scroll. Uses the
/// cross-platform `webview.eval()` (no native bridge needed).
// ENGINES: wkwebview, webview2, webkitgtk - portable: one webview eval, same call on the three engines.
#[tauri::command]
pub(crate) fn browser_exec_js(app: tauri::AppHandle, id: String, js: String) -> Result<(), String> {
    no_abort("browser_exec_js", move || {
        use tauri::Manager;
        let wv = app
            .get_webview(&browser_label(&id))
            .ok_or("no such browser pane")?;
        wv.eval(&js).map_err(|e| e.to_string())
    })
}

/// Native WKWebView history nav — REAL `goBack`/`goForward`/`reload` (vs the old
/// JS-history hack that just re-navigated to the current URL). `which`: 0=back,
/// 1=forward, 2=reload. UI methods, so they run on the main thread via
/// `with_webview`. macOS only (Win/Linux WebView2/WebKitGTK have own nav APIs).
#[cfg(target_os = "macos")]
pub(crate) fn wk_nav(wv: &tauri::Webview, which: u8) {
    let _ = wv.with_webview(move |platform| unsafe {
        use crate::mac::*;
        let wk = platform.inner() as id;
        match which {
            0 => {
                let _: id = msg_send![wk, goBack];
            }
            1 => {
                let _: id = msg_send![wk, goForward];
            }
            _ => {
                let _: id = msg_send![wk, reload];
            }
        }
    });
}

/// Real "Back" — WKWebView document history (not a JS re-nav).
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: WKWebView inline, then browser_win and browser_linux.
#[tauri::command]
pub(crate) fn browser_back(app: tauri::AppHandle, id: String) -> Result<(), String> {
    no_abort("browser_back", move || {
        use tauri::Manager;
        let wv = app.get_webview(&browser_label(&id)).ok_or("no such browser pane")?;
        #[cfg(target_os = "macos")]
        {
            wk_nav(&wv, 0);
            Ok(())
        }
        #[cfg(target_os = "windows")]
        {
            crate::browser_win::go_back(&wv)
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            crate::browser_linux::go_back(&wv)
        }
    })
}

/// Real "Forward" — WKWebView document history.
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: WKWebView inline, then browser_win and browser_linux.
#[tauri::command]
pub(crate) fn browser_forward(app: tauri::AppHandle, id: String) -> Result<(), String> {
    no_abort("browser_forward", move || {
        use tauri::Manager;
        let wv = app.get_webview(&browser_label(&id)).ok_or("no such browser pane")?;
        #[cfg(target_os = "macos")]
        {
            wk_nav(&wv, 1);
            Ok(())
        }
        #[cfg(target_os = "windows")]
        {
            crate::browser_win::go_forward(&wv)
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            crate::browser_linux::go_forward(&wv)
        }
    })
}

/// Real "Reload" — WKWebView reload (preserves history position, vs re-navigate).
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: WKWebView inline, then browser_win and browser_linux.
#[tauri::command]
pub(crate) fn browser_reload(app: tauri::AppHandle, id: String) -> Result<(), String> {
    no_abort("browser_reload", move || {
        use tauri::Manager;
        let wv = app.get_webview(&browser_label(&id)).ok_or("no such browser pane")?;
        #[cfg(target_os = "macos")]
        {
            wk_nav(&wv, 2);
            Ok(())
        }
        #[cfg(target_os = "windows")]
        {
            crate::browser_win::reload(&wv)
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            crate::browser_linux::reload(&wv)
        }
    })
}

/// Toggle the pane's Web Inspector (DevTools). Uses Tauri's own
/// open/close_devtools (the `devtools` Cargo feature is enabled so it's live in
/// release too) — no private API. Opens Safari's Web Inspector for the pane.
// ENGINES: wkwebview, webview2, webkitgtk - portable: the tauri devtools API answers on the three engines.
#[tauri::command]
pub(crate) fn browser_toggle_devtools(app: tauri::AppHandle, id: String) -> Result<(), String> {
    no_abort("browser_toggle_devtools", move || {
        use tauri::Manager;
        let wv = app.get_webview(&browser_label(&id)).ok_or("no such browser pane")?;
        if wv.is_devtools_open() {
            wv.close_devtools();
        } else {
            wv.open_devtools();
        }
        Ok(())
    })
}

/// Whether the pane's inspector is open. Read once when a heavy pane is about to
/// pause: a detached Web Inspector or the DevTools window takes the key/foreground
/// state from the Topics window, so without this exemption debugging a heavy page
/// would freeze the page being debugged.
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: the tauri devtools API on WKWebView and WebKitGTK; on WebView2 wry answers a constant false, so the top-level windows of the pane's own processes are searched for its DevTools window.
#[tauri::command]
pub(crate) fn browser_devtools_open(app: tauri::AppHandle, id: String) -> Result<bool, String> {
    no_abort("browser_devtools_open", move || {
        use tauri::Manager;
        let label = browser_label(&id);
        let wv = app.get_webview(&label).ok_or("no such browser pane")?;
        #[cfg(target_os = "windows")]
        {
            let _ = wv;
            return Ok(crate::pane_process_win::inspector_open(&label));
        }
        #[cfg(not(target_os = "windows"))]
        Ok(wv.is_devtools_open())
    })
}

/// Ask the engine to suspend a pane that is already hidden, after a heavy pane
/// paused. `true` only when WebView2 confirmed the suspend.
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: TrySuspend on WebView2; WKWebView and WebKitGTK answer false because hiding the view is their whole pause.
#[tauri::command]
pub(crate) async fn browser_try_suspend(app: tauri::AppHandle, id: String) -> Result<bool, String> {
    let label = browser_label(&id);
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let wv = app
            .get_webview(&label)
            .ok_or_else(|| "no such browser pane".to_string())?;
        #[cfg(target_os = "windows")]
        {
            return crate::pane_process_win::try_suspend_blocking(&wv);
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = wv;
            Ok(false)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Return AppKit first-responder to the MAIN webview (the React chrome). A native
/// browser pane is a sibling WKWebView that can hold keyboard first-responder, so
/// after interacting with a page a tab click can feel "stuck" in the pane. The tab
/// strip calls this on pointer-down. Principled AppKit hygiene (not a hide/kludge):
/// worst case it's a no-op. macOS only.
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: first responder on macOS, window focus elsewhere.
#[tauri::command]
pub(crate) fn browser_release_focus(app: tauri::AppHandle, window_label: Option<String>) -> Result<(), String> {
    no_abort("browser_release_focus", move || {
        browser_release_focus_inner(app, window_label)
    })
}

pub(crate) fn browser_release_focus_inner(app: tauri::AppHandle, window_label: Option<String>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use tauri::Manager;
        // Riporta il first-responder alla chrome React della finestra CHE HA
        // CHIESTO il rilascio, non sempre a `main`: in un pop-out il click su una
        // tab deve restituire il focus alla webview del pop-out, altrimenti la
        // pane browser del pop-out resterebbe "incollata" al first-responder. La
        // UI webview di una finestra ha la sua stessa etichetta (register_ui_webview).
        let host_label = window_label.as_deref().unwrap_or("main");
        if let Some(main_wv) = app.get_webview(host_label).or_else(|| app.get_webview("main")) {
            let _ = main_wv.with_webview(move |platform| unsafe {
                use crate::mac::*;
                let view = platform.inner() as id;
                if view == nil {
                    return;
                }
                let ns_window: id = msg_send![view, window];
                if ns_window != nil {
                    let _: () = msg_send![ns_window, makeFirstResponder: view];
                }
            });
        }
    }
    // Windows had the same problem and worse: there is no ambient rule that hands
    // the keyboard back, so once the pane's WebView2 holds it only the app can
    // move it, and until this arm existed nothing did. The tab strip called this
    // command on pointer-down and it did exactly nothing, because everything
    // that was not macOS fell into a single discard.
    //
    // A `SetFocus` on the client's child HWND is NOT the same thing and does not
    // work: tried from outside on the real machine on 2026-09-07, the focus
    // moved and the client still received nothing, because a WebView2 keeps its
    // own focus state inside the controller. `set_focus` is wry's word for
    // `MoveFocus(PROGRAMMATIC)` there and for `grab_focus` on WebKitGTK.
    #[cfg(not(target_os = "macos"))]
    {
        use tauri::Manager;
        let host_label = window_label.as_deref().unwrap_or("main");
        if let Some(ui) = app
            .get_webview(host_label)
            .or_else(|| app.get_webview("main"))
        {
            ui.set_focus().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Give the keyboard BACK to a browser pane's page: the inverse of
/// `browser_release_focus`, and the release-build twin of the debug-only
/// `focus_grab_browser`.
///
/// Find-in-pane (FIND-03): ⌘F typed inside a page opens the app's find bar,
/// which takes the system keyboard (`browser_release_focus`) so the letters
/// land in the bar and not in the page. Esc closes the bar and must put the
/// keyboard back where it was, inside the page; until this command existed
/// only a debug build could do that.
///
/// macOS: `makeFirstResponder:` on the pane's WKWebView, the body of
/// `focus_grab_browser_inner`. Elsewhere: `set_focus` on the pane's webview,
/// which is wry's `MoveFocus(PROGRAMMATIC)` on WebView2 and `grab_focus` on
/// WebKitGTK. Whether that really hands a child WebView2 the keyboard is NOT
/// measured from a Mac; the manual pass on the PC is the proof (task 4.3).
// ENGINES: wkwebview, webview2, webkitgtk - first responder on macOS, wry's set_focus (MoveFocus / grab_focus) elsewhere.
#[tauri::command]
pub(crate) fn browser_focus_pane(app: tauri::AppHandle, id: String) -> Result<(), String> {
    no_abort("browser_focus_pane", move || browser_focus_pane_inner(app, id))
}

pub(crate) fn browser_focus_pane_inner(app: tauri::AppHandle, id: String) -> Result<(), String> {
    use tauri::Manager;
    let wv = app
        .get_webview(&browser_label(&id))
        .ok_or("no such browser pane")?;
    #[cfg(target_os = "macos")]
    {
        wv.with_webview(move |platform| unsafe {
            use crate::mac::*;
            let view = platform.inner() as id;
            if view == nil {
                return;
            }
            let ns_window: id = msg_send![view, window];
            if ns_window != nil {
                let _: () = msg_send![ns_window, makeFirstResponder: view];
            }
        })
        .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        wv.set_focus().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Override the pane's User-Agent (device emulation). Empty string resets to the
/// default, which on macOS is the pane's signature (see `browser_identity`).
/// Takes effect on the next load, so the client reloads after setting it. Tutti e tre i motori: `setCustomUserAgent:` su WKWebView,
/// `ICoreWebView2Settings2::UserAgent` su WebView2, `WebKitSettings:user-agent`
/// su WebKitGTK.
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: WKWebView inline, then browser_win and browser_linux.
#[tauri::command]
pub(crate) fn browser_set_user_agent(app: tauri::AppHandle, id: String, ua: String) -> Result<(), String> {
    no_abort("browser_set_user_agent", move || browser_set_user_agent_inner(app, id, ua))
}

pub(crate) fn browser_set_user_agent_inner(app: tauri::AppHandle, id: String, ua: String) -> Result<(), String> {
    use tauri::Manager;
    let label = browser_label(&id);
    let wv = app.get_webview(&label).ok_or("no such browser pane")?;
    #[cfg(target_os = "macos")]
    {
        let _ = wv.with_webview(move |platform| unsafe {
            use crate::mac::*;
            let wk = platform.inner() as id;
            if ua.is_empty() {
                let _: () = msg_send![wk, setCustomUserAgent: nil];
            } else {
                let s_ns = nsstring(&ua);
                let s: id = objc2::rc::Retained::as_ptr(&s_ns) as id;
                let _: () = msg_send![wk, setCustomUserAgent: s];
            }
        });
    }
    // Su Windows serve anche l'etichetta, e il motivo e che WebView2 non sa
    // tornare indietro: la stringa vuota che qui sopra resetta WKWebView, li
    // viene rifiutata dal setter. Il default va quindi ricordato per pane, e
    // l'etichetta e la sua chiave.
    #[cfg(target_os = "windows")]
    {
        let _ = crate::browser_win::set_user_agent(&wv, label, ua);
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let _ = crate::browser_linux::set_user_agent(&wv, ua);
    }
    Ok(())
}

/// Stringify an NSString* (nil → ""). macOS objc helper.
#[cfg(target_os = "macos")]
pub(crate) unsafe fn ns_string_to_rust(obj: *mut objc2::runtime::AnyObject) -> String {
    use crate::mac::*;
    use std::ffi::CStr;
    use std::os::raw::c_char;
    if obj == nil {
        return String::new();
    }
    let c: *const c_char = msg_send![obj, UTF8String];
    if c.is_null() {
        String::new()
    } else {
        CStr::from_ptr(c).to_string_lossy().into_owned()
    }
}

/// (absoluteURL, title) for a WKBackForwardListItem* (nil-safe).
#[cfg(target_os = "macos")]
pub(crate) unsafe fn wk_bf_item_pair(item: *mut objc2::runtime::AnyObject) -> (String, String) {
    use crate::mac::*;
    if item == nil {
        return (String::new(), String::new());
    }
    let url: *mut objc2::runtime::AnyObject = msg_send![item, URL];
    let abs: *mut objc2::runtime::AnyObject = msg_send![url, absoluteString];
    let title: *mut objc2::runtime::AnyObject = msg_send![item, title];
    (ns_string_to_rust(abs), ns_string_to_rust(title))
}

/// Read the pane's WKBackForwardList → JSON {"entries":[{"url","title"}],"activeIndex":N}.
/// Powers the toolbar back/forward history dropdown (the client adds the 0-based
/// `index`). Channel + main-thread read (backForwardList is synchronous — no
/// completion handler). macOS only.
#[cfg(target_os = "macos")]
pub(crate) fn nav_entries_blocking(wv: &tauri::Webview) -> Result<String, String> {
    use std::sync::mpsc;
    use std::time::Duration;
    let (tx, rx) = mpsc::channel::<String>();
    wv.with_webview(move |platform| {
        use crate::mac::*;
        unsafe {
            let wk = platform.inner() as id;
            let bfl: id = msg_send![wk, backForwardList];
            let mut entries: Vec<serde_json::Value> = Vec::new();
            let back: id = if bfl != nil { msg_send![bfl, backList] } else { nil };
            let back_count: usize = if back != nil { msg_send![back, count] } else { 0 };
            for i in 0..back_count {
                let item: id = msg_send![back, objectAtIndex: i];
                let (u, t) = wk_bf_item_pair(item);
                entries.push(serde_json::json!({ "url": u, "title": t }));
            }
            let active_index = entries.len();
            let cur: id = if bfl != nil { msg_send![bfl, currentItem] } else { nil };
            if cur != nil {
                let (u, t) = wk_bf_item_pair(cur);
                entries.push(serde_json::json!({ "url": u, "title": t }));
            }
            let fwd: id = if bfl != nil { msg_send![bfl, forwardList] } else { nil };
            let fwd_count: usize = if fwd != nil { msg_send![fwd, count] } else { 0 };
            for i in 0..fwd_count {
                let item: id = msg_send![fwd, objectAtIndex: i];
                let (u, t) = wk_bf_item_pair(item);
                entries.push(serde_json::json!({ "url": u, "title": t }));
            }
            let out = serde_json::json!({ "entries": entries, "activeIndex": active_index });
            let _ = tx.send(out.to_string());
        }
    })
    .map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(3))
        .map_err(|_| "nav_entries timeout".to_string())
}

/// Navigate to an ABSOLUTE history index (as returned by nav_entries) via
/// `goToBackForwardListItem:`. Relative offset = index − backList.count (0 = current).
#[cfg(target_os = "macos")]
pub(crate) fn go_to_index_blocking(wv: &tauri::Webview, index: i64) {
    let _ = wv.with_webview(move |platform| unsafe {
        use crate::mac::*;
        let wk = platform.inner() as id;
        let bfl: id = msg_send![wk, backForwardList];
        if bfl == nil {
            return;
        }
        let back: id = msg_send![bfl, backList];
        let back_count: i64 = if back != nil {
            let c: usize = msg_send![back, count];
            c as i64
        } else {
            0
        };
        let rel: i64 = index - back_count;
        if rel == 0 {
            return;
        }
        let item: id = msg_send![bfl, itemAtIndex: rel];
        if item != nil {
            let _: id = msg_send![wk, goToBackForwardListItem: item];
        }
    });
}

/// Browser pane back/forward history entries (JSON). Async (off-main) like
/// browser_eval_js — `with_webview` hops to the main thread.
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: WKWebView inline, then browser_win and browser_linux.
#[tauri::command]
pub(crate) async fn browser_nav_entries(app: tauri::AppHandle, id: String) -> Result<String, String> {
    let label = browser_label(&id);
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let wv = app
            .get_webview(&label)
            .ok_or_else(|| "no such browser pane".to_string())?;
        #[cfg(target_os = "macos")]
        {
            return nav_entries_blocking(&wv);
        }
        #[cfg(target_os = "windows")]
        {
            return crate::browser_win::nav_entries(&wv);
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            return crate::browser_linux::nav_entries(&wv);
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Jump to an absolute back/forward history index.
// ENGINES: wkwebview, webkitgtk - per-engine arms below: WKWebView inline, then browser_linux.
// ENGINES-GAP: webview2 - WebView2 exposes no history list, so there is no index for this jump to land on (PARITY-GAP in browser_win.rs).
#[tauri::command]
pub(crate) fn browser_go_to_index(app: tauri::AppHandle, id: String, index: i64) -> Result<(), String> {
    no_abort("browser_go_to_index", move || {
        use tauri::Manager;
        let wv = app
            .get_webview(&browser_label(&id))
            .ok_or("no such browser pane")?;
        #[cfg(target_os = "macos")]
        {
            go_to_index_blocking(&wv, index);
            Ok(())
        }
        // WebView2 non ha la lista della cronologia, quindi non c'e un indice a
        // cui saltare: `browser_win::nav_entries` restituisce una lista vuota e
        // la UI non offre nemmeno la voce. Resta un no-op dichiarato.
        #[cfg(target_os = "windows")]
        {
            let _ = (wv, index);
            Ok(())
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            crate::browser_linux::go_to_index(&wv, index)
        }
    })
}

#[cfg(all(test, target_os = "macos"))]
mod screenshot_tests {
    use super::{clamp_position_to_monitors, nsimage_to_png_base64};
    use crate::mac::*;

    // Headless proof of the novel conversion chain (no webview / app / run-loop):
    // a synthetic 4x4 RGBA NSImage → nsimage_to_png_base64 → a string whose bytes
    // are a real PNG. PNG magic (\x89PNG\r\n\x1a\n) base64-encodes to a fixed
    // "iVBORw0KGgo" prefix, so a prefix check needs no base64 decoder.
    #[test]
    fn nsimage_converts_to_valid_png_base64() {
        unsafe {
            let cs_ns = nsstring("NSDeviceRGBColorSpace");
            let cs: id = objc2::rc::Retained::as_ptr(&cs_ns) as id;
            let rep: id = msg_send![class!(NSBitmapImageRep), alloc];
            let rep: id = msg_send![rep,
                initWithBitmapDataPlanes: std::ptr::null_mut::<*mut u8>()
                pixelsWide: 4i64
                pixelsHigh: 4i64
                bitsPerSample: 8i64
                samplesPerPixel: 4i64
                hasAlpha: YES
                isPlanar: NO
                colorSpaceName: cs
                bytesPerRow: 0i64
                bitsPerPixel: 0i64];
            assert!(rep != nil, "failed to create NSBitmapImageRep");

            let img: id = msg_send![class!(NSImage), alloc];
            let img: id = msg_send![img, initWithSize: NSSize::new(4.0, 4.0)];
            let _: () = msg_send![img, addRepresentation: rep];

            let out = nsimage_to_png_base64(img).expect("conversion failed");
            assert!(
                out.starts_with("iVBORw0KGgo"),
                "not a PNG; got prefix {:?}",
                &out[..out.len().min(16)]
            );
            assert!(out.len() > 32, "PNG base64 implausibly short: {}", out.len());
        }
    }

    // The on-screen guarantee behind ensure_window_visible: a window whose last
    // position lived on a since-disconnected display must be re-anchored fully
    // inside a live monitor, while a still-valid position is left untouched.
    #[test]
    fn clamp_reanchors_off_screen_and_honors_valid() {
        // Single built-in display at the origin, 1440x900 logical-as-physical.
        let builtin = (0i32, 0i32, 1440u32, 900u32);

        // The real field case: window last seen at (-784,-1410) on an external
        // ultrawide ABOVE the laptop; that display is now unplugged → must land
        // fully inside the built-in (top-left non-negative, fits the monitor).
        let (nx, ny) =
            clamp_position_to_monitors((-784, -1410), (1400, 900), &[builtin]).expect("some pos");
        assert!(nx >= 0 && ny >= 0, "re-anchored off-screen: {nx},{ny}");
        assert!(nx + 1400 <= 1440 && ny + 900 <= 900, "window not inside monitor: {nx},{ny}");

        // A position with its top edge on the built-in is honored verbatim.
        assert_eq!(
            clamp_position_to_monitors((100, 50), (600, 400), &[builtin]),
            Some((100, 50))
        );

        // No monitors enumerated → None, so the caller centers instead of trusting
        // a stale rect.
        assert_eq!(clamp_position_to_monitors((10, 10), (600, 400), &[]), None);

        // Multi-monitor: the external-above position is still valid while that
        // monitor is attached (negative Y honored), then re-anchored once it's gone.
        let external_above = (-784i32, -1410i32, 3440u32, 1410u32);
        assert_eq!(
            clamp_position_to_monitors((-784, -1410), (1400, 900), &[builtin, external_above]),
            Some((-784, -1410)),
            "valid position on the attached external display must be honored"
        );
    }
}

/// L'etichetta di una pane browser, e cosa succede quando la sua vista rifiuta
/// di morire.
///
/// La catena che questi test chiudono: col mutex del dispatcher avvelenato
/// `Webview::close()` panica, quindi `on_webview_close` non gira mai e
/// l'etichetta resta REGISTRATA nel manager di tauri; `browser_open` sullo
/// stesso id trovava quella webview e prendeva il ramo di RIUSO, riconsegnando
/// la stessa vista morta. «Ricrea la scheda» non ricreava niente.
#[cfg(test)]
mod browser_label_tests {
    use super::{browser_label, burn_pane_label, close_verdict, pane_id_from_label, pane_label_generation};
    use std::collections::HashSet;

    // Il registro delle bruciature è un globale di processo: ogni test usa un id
    // suo, così l'ordine di esecuzione non conta.

    #[test]
    fn una_pane_sana_ha_l_etichetta_semplice() {
        assert_eq!(pane_label_generation("sana"), 0);
        assert_eq!(browser_label("sana"), "browserpane-sana");
    }

    /// Il cuore della cura: dopo la bruciatura l'etichetta è DIVERSA, quindi
    /// `app.get_webview(&browser_label(id))` non trova più la vista morta e
    /// `browser_open` cade nel ramo di CREAZIONE invece che in quello di riuso.
    #[test]
    fn bruciare_cambia_l_etichetta_cosi_open_non_puo_riusare() {
        let id = "bruciata";
        let prima = browser_label(id);
        assert_eq!(burn_pane_label(id), 1);
        let dopo = browser_label(id);
        assert_ne!(prima, dopo, "l'etichetta bruciata non va riusata");
        assert_eq!(dopo, "browserpane-~1~bruciata");
    }

    /// Una vista può morire due volte: la generazione sale, e ogni giro dà
    /// un'etichetta ancora libera.
    #[test]
    fn bruciature_ripetute_salgono_di_generazione() {
        let id = "due-volte";
        assert_eq!(burn_pane_label(id), 1);
        let g1 = browser_label(id);
        assert_eq!(burn_pane_label(id), 2);
        assert_eq!(pane_label_generation(id), 2);
        assert_ne!(g1, browser_label(id));
    }

    /// L'id resta l'id: è come chiamano la pane il client, gli agenti e le cache
    /// (bounds, corner, nav-error). Bruciare l'etichetta non deve rinominarla.
    #[test]
    fn l_id_sopravvive_alla_bruciatura() {
        let id = "id-stabile";
        assert_eq!(pane_id_from_label(&browser_label(id)), Some(id));
        burn_pane_label(id);
        assert_eq!(pane_id_from_label(&browser_label(id)), Some(id));
    }

    /// `browser_list` filtra per prefisso: una pane rigenerata deve restare
    /// visibile, e la sua etichetta vecchia (webview morta ancora registrata)
    /// deve risalire allo STESSO id — è così che la lista le collassa in una.
    #[test]
    fn vecchia_e_nuova_etichetta_danno_lo_stesso_id() {
        assert!(browser_label("prefisso").starts_with("browserpane-"));
        assert_eq!(pane_id_from_label("browserpane-x"), Some("x"));
        assert_eq!(pane_id_from_label("browserpane-~3~x"), Some("x"));
    }

    /// Etichette che non sono di una pane browser non vanno interpretate.
    #[test]
    fn le_etichette_altrui_non_sono_pane() {
        assert_eq!(pane_id_from_label("main"), None);
        assert_eq!(pane_id_from_label("popout-1"), None);
    }

    /// Un id che comincia per `~` senza generazione valida non viene mutilato:
    /// meglio restituire il resto così com'è che inventare un id.
    #[test]
    fn una_tilde_che_non_e_una_generazione_resta_nell_id() {
        assert_eq!(pane_id_from_label("browserpane-~strano"), Some("~strano"));
        assert_eq!(pane_id_from_label("browserpane-~~x"), Some("~~x"));
    }

    /// Una chiusura riuscita non brucia niente: l'etichetta è libera e la pane
    /// riapre esattamente dov'era, che è il caso di gran lunga più comune.
    #[test]
    fn una_chiusura_riuscita_non_brucia_niente() {
        let id = "chiusa-bene";
        assert!(close_verdict(id, false).is_ok());
        assert_eq!(pane_label_generation(id), 0);
    }

    /// LA CATENA, in miniatura. `manager` è il registro di tauri: `browser_open`
    /// prende il ramo di riuso esattamente quando contiene `browser_label(id)`.
    ///
    /// Col mutex avvelenato `Webview::close()` panica prima di
    /// `on_webview_close`, quindi l'etichetta resta dentro. Prima: la
    /// riapertura la ritrovava e riconsegnava la vista morta — «Ricrea la
    /// scheda» non ricreava niente. Adesso l'etichetta è bruciata e quel
    /// `contains` è falso: `browser_open` CREA.
    #[test]
    fn una_vista_che_non_muore_brucia_l_etichetta_e_open_deve_creare() {
        let id = "avvelenata";
        let mut manager: HashSet<String> = HashSet::new();
        manager.insert(browser_label(id)); // la vista viva, prima della chiusura

        let verdict = close_verdict(id, manager.contains(&browser_label(id)));
        assert!(verdict.is_err(), "una vista sopravvissuta non è una chiusura riuscita");

        assert!(
            !manager.contains(&browser_label(id)),
            "browser_open deve CREARE una vista nuova, non riusare quella morta"
        );
        // La morta è ancora appesa al manager sotto l'etichetta vecchia — e
        // risale allo stesso id, così `browser_list` non conta due pane per una.
        let ids: Vec<&str> = manager.iter().filter_map(|l| pane_id_from_label(l)).collect();
        assert_eq!(ids, vec![id]);
    }
}

/// The cache cleanup may name cache types only. These are pure checks on the
/// key lists that `cache_only_data_types` builds the WebKit set from: a cache
/// list that grew a cookie key would remove logins from every closed browser.
#[cfg(test)]
mod cache_data_types {
    use super::{CACHE_DATA_TYPE_KEYS, IDENTITY_DATA_TYPE_KEYS, KNOWN_DATA_TYPE_KEYS};

    #[test]
    fn the_cache_list_shares_no_key_with_the_identity_list() {
        for key in CACHE_DATA_TYPE_KEYS {
            assert!(
                !IDENTITY_DATA_TYPE_KEYS.contains(&key),
                "{key} is identity (login) data and must not be emptied with the cache"
            );
        }
    }

    #[test]
    fn the_cache_list_names_only_known_keys_and_is_not_empty() {
        assert!(!CACHE_DATA_TYPE_KEYS.is_empty(), "an empty list would remove nothing, silently");
        for key in CACHE_DATA_TYPE_KEYS {
            assert!(KNOWN_DATA_TYPE_KEYS.contains(&key), "{key} is not a known data type key");
        }
        for key in IDENTITY_DATA_TYPE_KEYS {
            assert!(KNOWN_DATA_TYPE_KEYS.contains(&key), "{key} is not a known data type key");
        }
    }

    #[test]
    fn the_cache_list_is_the_four_cache_types_the_pane_close_always_removed() {
        let mut got: Vec<&str> = CACHE_DATA_TYPE_KEYS.to_vec();
        got.sort();
        assert_eq!(got, vec!["diskCache", "fetchCache", "memoryCache", "serviceWorkers"]);
    }

    /// On macOS the keys of the WebKit table are the known keys, no more, no less:
    /// a key in one list and not in the other would be removed by name only.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_webkit_table_has_exactly_the_known_keys() {
        let mut table: Vec<&str> = unsafe { super::known_data_types() }.iter().map(|(_, k)| *k).collect();
        table.sort();
        let mut known: Vec<&str> = KNOWN_DATA_TYPE_KEYS.to_vec();
        known.sort();
        assert_eq!(table, known);
    }
}

/// Il reaper decide con due permessi, non uno: ORFANO e FERMO. Ogni test qui
/// toglie UNO dei due e pretende che lo store sopravviva — è l'unico modo di
/// provare che nessuno dei due è decorativo.
///
/// Il tempo si inietta (`now`) invece di riscrivere gli mtime: una cartella
/// creata ora, guardata da un `now` spostato avanti di un mese, è vecchia di un
/// mese, e il test non dipende da quali syscall per i timestamp esistono.
#[cfg(all(test, target_os = "macos"))]
mod reaper_degli_store {
    use super::{data_store_uuid_for, stale_store_uuids, uuid_bytes_from_str, uuid_str_from_bytes};
    use std::time::{Duration, SystemTime};

    /// Una cartella temporanea con dentro uno store per ciascun contextId.
    fn store_dir(ids: &[&str]) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "topics-reap-test-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        for id in ids {
            let uuid = uuid_str_from_bytes(&data_store_uuid_for(id));
            std::fs::create_dir_all(dir.join(&uuid).join("Cookies")).expect("mkdir store");
        }
        dir
    }

    fn fra(giorni: u64) -> SystemTime {
        SystemTime::now() + Duration::from_secs(giorni * 86_400)
    }

    /// A keep list as the server sends it: never empty, here with an id that
    /// has no store in the folder.
    fn others() -> Vec<String> {
        vec!["browser:another-one".to_string()]
    }

    #[test]
    fn orfano_e_fermo_se_ne_va() {
        let dir = store_dir(&["browser:abbandonato"]);
        let victims = stale_store_uuids(&dir, &others(), 30, fra(60));
        assert_eq!(victims.len(), 1, "orfano da 60 giorni: è la coda lunga");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_shared_profiles_are_never_reaped() {
        let dir = store_dir(&[crate::browser_profile::SHARED_STORES[0], crate::browser_profile::SHARED_STORES[1], "browser:abbandonato"]);
        let victims = stale_store_uuids(&dir, &others(), 30, fra(3650));
        assert_eq!(victims, [uuid_str_from_bytes(&data_store_uuid_for("browser:abbandonato"))]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_empty_keep_list_reaps_nothing() {
        let dir = store_dir(&["browser:abbandonato"]);
        // The store the test above reaps, at the same age. With no id kept every
        // store is an orphan, which only a list that went wrong says.
        let victims = stale_store_uuids(&dir, &[], 30, fra(60));
        assert!(victims.is_empty(), "an empty keep list is not a permission");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn a_store_whose_age_cannot_be_read_is_not_old() {
        use std::os::unix::fs::PermissionsExt;
        let dir = store_dir(&["browser:unreadable"]);
        let store = std::fs::read_dir(&dir).expect("dir").flatten().next().expect("store").path();
        // Its children cannot be listed, so its newest mtime is unknown: an age
        // that cannot be measured must not read as sixty days.
        std::fs::set_permissions(&store, std::fs::Permissions::from_mode(0o000)).expect("chmod");
        let listable = std::fs::read_dir(&store).is_ok();
        let victims = stale_store_uuids(&dir, &others(), 30, fra(60));
        std::fs::set_permissions(&store, std::fs::Permissions::from_mode(0o755)).expect("chmod back");
        let _ = std::fs::remove_dir_all(&dir);
        if listable {
            return; // root lists it anyway: there is no unreadable store to test.
        }
        assert!(victims.is_empty(), "an unreadable store is kept");
    }

    #[test]
    fn una_pane_lo_rivendica_e_non_si_tocca_a_nessuna_eta() {
        let dir = store_dir(&["browser:vivo"]);
        // Fermo da DIECI ANNI, ma una pane esiste ancora: il sito che apri due
        // volte l'anno è proprio quello di cui non vuoi rifare il login.
        let victims = stale_store_uuids(&dir, &["browser:vivo".to_string()], 30, fra(3650));
        assert!(victims.is_empty(), "keep_ids vince sull'età, sempre");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn orfano_ma_ancora_caldo_resta() {
        let dir = store_dir(&["browser:di-ieri"]);
        // Orfano nella lista, ma toccato adesso: chiudere una tab e riaprirla
        // fra un minuto non deve passare dallo spazzino.
        let victims = stale_store_uuids(&dir, &others(), 30, SystemTime::now());
        assert!(victims.is_empty(), "l'età manca: nessun permesso");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn un_max_age_a_zero_non_fa_piazza_pulita() {
        let dir = store_dir(&["browser:qualunque"]);
        // Il pavimento di 7 giorni è la rete sotto un chiamante sbagliato:
        // con 0 il peggio che può fare è rimuovere roba ferma da una settimana.
        let victims = stale_store_uuids(&dir, &others(), 0, fra(3));
        assert!(victims.is_empty(), "0 giorni deve valere MIN_REAP_AGE_DAYS");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn quello_che_non_e_un_uuid_non_e_roba_nostra() {
        let dir = store_dir(&[]);
        std::fs::create_dir_all(dir.join("Default")).expect("mkdir");
        std::fs::write(dir.join("salt"), b"x").expect("write");
        let victims = stale_store_uuids(&dir, &others(), 30, fra(999));
        assert!(victims.is_empty(), "solo le cartelle-UUID sono store");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn i_byte_dell_uuid_fanno_andata_e_ritorno() {
        // Se scrittura e lettura del nome cartella divergessero, il reaper
        // guarderebbe uno store e ne cancellerebbe un altro.
        let bytes = data_store_uuid_for("browser:andata-e-ritorno");
        let s = uuid_str_from_bytes(&bytes);
        assert_eq!(s.len(), 36);
        assert_eq!(uuid_bytes_from_str(&s), Some(bytes));
        assert_eq!(uuid_bytes_from_str("non-un-uuid"), None);
    }
}

/// Chi tiene in vita una pane browser, e chi la lascia andare.
///
/// La catena che questi test chiudono: una UI ricaricata o rimontata lascia
/// dietro di sé webview che nessuno disegna più, invisibili per definizione e
/// quindi impossibili da chiudere a mano. Il reclamo le trova. Ma il verdetto ha
/// una regola in più delle altre, ed è quella che protegge il caso opposto: una
/// finestra che si sta ancora aprendo ha già le sue pane e non ha ancora una UI
/// che possa battere, e chiuderle lì sarebbe peggio del problema.
#[cfg(test)]
mod browser_claim_tests {
    use super::{orphan_views, LiveView, WindowClaim, CLAIM_FRESH_MS, CLAIM_GRACE_MS};
    use std::collections::{HashMap, HashSet};

    /// Un istante «adesso» lontano da zero, così `now - x` non satura per caso e
    /// una regola rotta si vede invece di sembrare giusta.
    const NOW: u64 = 10_000_000;

    fn claim(seen_ms: u64, ids: &[&str]) -> WindowClaim {
        WindowClaim {
            seen_ms,
            ids: ids.iter().map(|s| (*s).to_string()).collect::<HashSet<String>>(),
        }
    }

    fn view(id: &str, host: &str, host_alive: bool) -> LiveView {
        LiveView { id: id.to_string(), host: host.to_string(), host_alive }
    }

    fn claims(entries: &[(&str, WindowClaim)]) -> HashMap<String, WindowClaim> {
        entries
            .iter()
            .map(|(k, v)| ((*k).to_string(), claim(v.seen_ms, &v.ids.iter().map(String::as_str).collect::<Vec<_>>())))
            .collect()
    }

    fn since(entries: &[(&str, u64)]) -> HashMap<String, u64> {
        entries.iter().map(|(k, v)| ((*k).to_string(), *v)).collect()
    }

    fn run(
        live: &[LiveView],
        c: &HashMap<String, WindowClaim>,
        s: &HashMap<String, u64>,
    ) -> Vec<String> {
        orphan_views(live, c, s, NOW, CLAIM_FRESH_MS, CLAIM_GRACE_MS)
    }

    /// Il caso normale: la UI dice che la pane è sua, e la pane resta. Se questo
    /// cedesse, il battito chiuderebbe le schede che l'utente sta guardando.
    #[test]
    fn una_pane_reclamata_non_si_tocca() {
        let live = [view("pane-a", "main", true)];
        let c = claims(&[("main", claim(NOW, &["pane-a"]))]);
        let s = since(&[("pane-a", NOW - CLAIM_GRACE_MS * 10)]);
        assert!(run(&live, &c, &s).is_empty(), "chi è reclamato non è orfano");
    }

    /// Il boot, ed è la regressione da non fare: la finestra c'è, le sue pane
    /// pure, ma la sua UI non ha ancora battuto. Silenzio vecchio non è
    /// abbandono, è «non lo so ancora».
    #[test]
    fn un_reclamo_stantio_dell_ospite_non_autorizza_niente() {
        let live = [view("pane-a", "space-1", true)];
        let c = claims(&[("space-1", claim(NOW - CLAIM_FRESH_MS - 1, &[]))]);
        let s = since(&[("pane-a", NOW - CLAIM_GRACE_MS - 1)]);
        assert!(
            run(&live, &c, &s).is_empty(),
            "un ospite che non parla da troppo non può condannare le sue pane"
        );
    }

    /// Il caso per cui esiste tutto il meccanismo: l'ospite è vivo, ha appena
    /// parlato, e nel suo elenco quella pane non c'è. Passata la grazia, non ha
    /// più nessuno.
    #[test]
    fn non_reclamata_da_un_ospite_fresco_e_fuori_grazia_e_orfana() {
        let live = [view("pane-a", "space-1", true)];
        let c = claims(&[("space-1", claim(NOW, &["pane-b"]))]);
        let s = since(&[("pane-a", NOW - CLAIM_GRACE_MS - 1)]);
        assert_eq!(run(&live, &c, &s), vec!["pane-a".to_string()]);
    }

    /// Stessa scena, un millisecondo prima: la grazia serve a coprire il giro
    /// fra l'apertura di una pane e il primo battito che la nomina. Senza,
    /// ogni pane nuova morirebbe appena nata.
    #[test]
    fn dentro_la_grazia_non_si_chiude_ancora() {
        let live = [view("pane-a", "space-1", true)];
        let c = claims(&[("space-1", claim(NOW, &["pane-b"]))]);
        let s = since(&[("pane-a", NOW - CLAIM_GRACE_MS)]);
        assert!(run(&live, &c, &s).is_empty(), "la grazia non è ancora scaduta");
        // E una pane mai vista prima non ha nemmeno un istante da cui contare.
        assert!(run(&live, &c, &since(&[])).is_empty(), "senza scadenza non si scade");
    }

    /// L'orfana vera: la finestra che la ospitava non c'è più. Nessuna UI potrà
    /// mai più nominarla e non c'è una finestra da cui chiuderla, quindi la
    /// grazia qui non serve a niente.
    #[test]
    fn una_vista_senza_finestra_ospite_e_orfana_subito() {
        let live = [view("pane-a", "detach-morto", false)];
        let c = claims(&[("main", claim(NOW, &["pane-b"]))]);
        let s = since(&[("pane-a", NOW)]);
        assert_eq!(run(&live, &c, &s), vec!["pane-a".to_string()]);
    }

    /// Succede davvero: `browser_open` ricade su `main` quando l'etichetta della
    /// finestra è sconosciuta, quindi una pane disegnata da un pop-out può
    /// essere ospitata da `main`. Chiedere che a rivendicarla sia proprio
    /// l'ospite la condannerebbe. Basta che UNA finestra fresca la nomini.
    #[test]
    fn reclamata_da_un_altra_finestra_resta_viva_anche_ospitata_da_main() {
        let live = [view("pane-a", "main", true)];
        let c = claims(&[
            // main ha parlato e non l'ha detta sua...
            ("main", claim(NOW, &["pane-b"])),
            // ...ma il pop-out che la disegna sì.
            ("detach-99", claim(NOW, &["pane-a"])),
        ]);
        let s = since(&[("pane-a", NOW - CLAIM_GRACE_MS * 10)]);
        assert!(
            run(&live, &c, &s).is_empty(),
            "il reclamo vale da qualsiasi finestra, non solo dall'ospite"
        );
    }
}
#[cfg(test)]
mod browser_open_reuse_tests {
    use super::{close_is_for_this_host, plan_browser_open, reused_view_url, BrowserOpenPlan};

    /// A live view is reused whatever url the pane asks for: the url is not
    /// even an input of the decision, so no request can turn a reuse into a
    /// navigation.
    #[test]
    fn a_live_view_in_the_asking_window_is_reused_where_it_is() {
        assert_eq!(
            plan_browser_open(true, Some("main"), Some("main")),
            BrowserOpenPlan::Reuse { reparent: false },
        );
    }

    /// The pop-out case: the page lives in `main`, the pop-out asks for it.
    #[test]
    fn a_live_view_asked_by_another_window_moves_there() {
        assert_eq!(
            plan_browser_open(true, Some("main"), Some("detach-1a2b3c4d")),
            BrowserOpenPlan::Reuse { reparent: true },
        );
    }

    /// An asking window that does not exist (closed meanwhile) must not drag
    /// the view to a fallback: it stays in the window still showing it.
    #[test]
    fn an_unknown_asking_window_leaves_the_view_where_it_is() {
        assert_eq!(
            plan_browser_open(true, Some("detach-1a2b3c4d"), None),
            BrowserOpenPlan::Reuse { reparent: false },
        );
    }

    /// No live view (never opened, closed, or label burned because it died):
    /// built fresh, which is the only branch that loads the requested url.
    #[test]
    fn a_missing_or_dead_view_is_created() {
        assert_eq!(plan_browser_open(false, None, Some("main")), BrowserOpenPlan::Create);
        assert_eq!(plan_browser_open(false, None, None), BrowserOpenPlan::Create);
    }

    /// The answer of a reuse is where the page IS, not what the pane asked.
    #[test]
    fn a_reused_view_reports_its_own_url() {
        assert_eq!(
            reused_view_url(Some("https://example.com/deep#s2".into()), "https://example.com/start"),
            "https://example.com/deep#s2",
        );
    }

    /// Nothing known (the KVO has not spoken yet): the requested url is the
    /// best answer, and an empty one (teardown) is not a place.
    #[test]
    fn an_unknown_url_falls_back_to_the_requested_one() {
        assert_eq!(reused_view_url(None, "https://example.com/start"), "https://example.com/start");
        assert_eq!(reused_view_url(Some(String::new()), "https://example.com/start"), "https://example.com/start");
    }

    /// The deferred close of a surface that let go of a view must not kill it
    /// after another window took it over.
    #[test]
    fn a_conditional_close_spares_a_view_that_moved() {
        assert!(!close_is_for_this_host(Some("detach-1a2b3c4d"), Some("main")));
        assert!(close_is_for_this_host(Some("main"), Some("main")));
    }

    /// An unconditional close (a real close of a tab, an agent, an older
    /// client) and a close of a view that is already gone always run.
    #[test]
    fn an_unconditional_or_viewless_close_runs() {
        assert!(close_is_for_this_host(Some("detach-1a2b3c4d"), None));
        assert!(close_is_for_this_host(None, Some("main")));
        assert!(close_is_for_this_host(None, None));
    }
}

#[cfg(test)]
mod repaint_nudge_tests {
    use super::coming_on_screen;

    #[test]
    fn first_push_and_return_from_park_nudge() {
        let on = (10.0, 20.0, 800.0, 600.0);
        let parked = (-100000.0, 0.0, 800.0, 600.0);
        assert!(coming_on_screen(None, on));
        assert!(coming_on_screen(Some(parked), on));
    }

    #[test]
    fn moves_and_parks_do_not_nudge() {
        let on = (10.0, 20.0, 800.0, 600.0);
        let parked = (-100000.0, 0.0, 800.0, 600.0);
        assert!(!coming_on_screen(Some(on), (10.0, 20.0, 900.0, 600.0)));
        assert!(!coming_on_screen(Some(on), parked));
        assert!(!coming_on_screen(None, parked));
    }
}

#[cfg(test)]
mod corner_plan_tests {
    use super::corner_plan;

    const WIN: (f64, f64) = (1720.0, 1410.0);

    /// 25/11: the island page rounds all four corners to its own radius,
    /// wherever it sits — the inner ones beside the column included.
    #[test]
    fn un_isola_arrotonda_i_quattro_angoli_al_suo_raggio() {
        let island = (634.0, 46.0, 1080.0, 1358.0);
        assert_eq!(corner_plan(island, WIN, 16.0, 10.0, true), (0b1111, 10.0));
    }

    /// Without the island signal the ruling of July stands: only the corner
    /// that meets the window's rounds, to the window's radius.
    #[test]
    fn senza_isola_solo_l_angolo_della_finestra() {
        let slab = (628.0, 40.0, 1092.0, 1370.0);
        assert_eq!(corner_plan(slab, WIN, 16.0, 0.0, false), (0b1000, 16.0));
        // A floating card declares a radius but no island: still the window rule.
        assert_eq!(corner_plan(slab, WIN, 16.0, 10.0, false), (0b1000, 16.0));
    }

    /// An island with no radius declared is not an island.
    #[test]
    fn un_isola_senza_raggio_resta_alla_regola_della_finestra() {
        let mid = (400.0, 300.0, 200.0, 200.0);
        assert_eq!(corner_plan(mid, WIN, 16.0, 0.0, true), (0, 16.0));
    }
}

#[cfg(test)]
#[path = "browser_panes_download_tests.rs"]
mod download_finish_tests;

#[cfg(test)]
mod popup_close_url_tests {
    use super::*;

    #[test]
    fn the_close_redirect_matches_as_webkit_spells_it() {
        // The spelling the navigation handler received, wry 0.57.1 on macOS 26.
        assert!(is_popup_close_url("about:blank%23topics-popup-close"));
        assert!(is_popup_close_url(POPUP_CLOSE_URL));
    }

    #[test]
    fn no_other_page_closes_the_popup() {
        assert!(!is_popup_close_url("about:blank"));
        assert!(!is_popup_close_url("https://example.com/#topics-popup-close"));
        assert!(!is_popup_close_url("https://example.com/?u=about:blank%23topics-popup-close"));
    }
}

#[cfg(test)]
mod popup_registry_tests {
    use super::newest_live_popup;

    #[test]
    fn the_newest_live_popup_of_the_pane_is_on_top_and_closed_ones_leave() {
        let entry = |label: &str, pane: &str| (label.to_string(), pane.to_string());
        let mut popups = vec![entry("page-popup-0", "a"), entry("page-popup-1", "a"), entry("page-popup-2", "b")];
        assert_eq!(newest_live_popup(&mut popups, "a", |_| true).as_deref(), Some("page-popup-1"));
        assert_eq!(newest_live_popup(&mut popups, "a", |l| l != "page-popup-1").as_deref(), Some("page-popup-0"));
        assert_eq!(popups.len(), 2);
        assert_eq!(newest_live_popup(&mut popups, "c", |_| true), None);
    }
}
