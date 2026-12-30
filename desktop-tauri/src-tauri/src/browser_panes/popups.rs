//! What a page opens: new-tab requests, script popups and their registry.

use super::*;

/// A `window.open` / `target=_blank` a page asked for, waiting for the client to
/// turn it into a TAB.
///
/// It is a REQUEST, not a navigation: the pane that asked keeps its page, and
/// the client decides where the tab lands (the same strip, beside the pane that
/// asked). Same per-pane scoped-drain contract as NAV_ERROR_EVENTS.
#[derive(Clone, Serialize)]
pub(crate) struct NewTabMsg {
    pub(crate) url: String,
    // Pane that asked for it: internal scoping only, like NavErrorMsg.
    #[serde(skip)]
    pub(crate) pane_id: String,
}

pub(crate) static NEW_TAB_REQUESTS: std::sync::Mutex<Vec<NewTabMsg>> = std::sync::Mutex::new(Vec::new());

/// Above any believable burst of user-opened tabs, low enough that a page stuck
/// in a `window.open` loop cannot use it as unbounded memory.
pub(crate) const NEW_TAB_QUEUE_MAX: usize = 64;

/// Where a popup goes when its page calls `window.close()`.
///
/// wry does not implement `webViewDidClose`: without this detour a login popup
/// (Google GIS, OAuth) handed the credential to the opener page and then stayed
/// open, empty, forever. The popup's startup script redirects `close()` here,
/// and `on_navigation` closes the window.
pub(crate) const POPUP_CLOSE_URL: &str = "about:blank#topics-popup-close";

pub(crate) const POPUP_CLOSE_JS: &str =
    "try{window.close=function(){location.replace('about:blank#topics-popup-close');};}catch(e){}";

/// macOS, wry >= 0.57: a popup built on its opener's configuration shares the
/// opener's `WKUserContentController` and no longer adds its own initialization
/// scripts (wry#1876). `POPUP_CLOSE_JS` on the popup therefore does not run, and
/// `window.close()` closes nothing. The popup inherits the PANE's scripts, so the
/// same redirect is installed there, guarded by `window.opener`: a pane page that
/// calls `close()` must not land on `about:blank`. On Windows and Linux the popup
/// has its own webview and script and is unchanged. A popup opened with `noopener`
/// has no opener and is not covered; such a page cannot hand anything to its parent,
/// so it is not the login case.
#[cfg(target_os = "macos")]
pub(crate) const POPUP_CLOSE_FROM_PANE_JS: &str =
    "try{if(window.opener){window.close=function(){location.replace('about:blank#topics-popup-close');};}}catch(e){}";

pub(crate) static POPUP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// The popups opened from each pane, oldest first, as (popup label, pane id).
/// Closed ones are dropped when the list is next read, so no close hook is needed.
static PANE_POPUPS: std::sync::Mutex<Vec<(String, String)>> = std::sync::Mutex::new(Vec::new());

pub(crate) fn pane_popups() -> std::sync::MutexGuard<'static, Vec<(String, String)>> {
    PANE_POPUPS.lock().unwrap_or_else(|e| e.into_inner())
}

/// The popup on top for `pane_id`: the last one opened that is still alive.
pub(crate) fn newest_live_popup(
    popups: &mut Vec<(String, String)>,
    pane_id: &str,
    is_live: impl Fn(&str) -> bool,
) -> Option<String> {
    popups.retain(|(label, _)| is_live(label));
    popups.iter().rev().find(|(_, pane)| pane == pane_id).map(|(label, _)| label.clone())
}

/// The webview an agent's read or action addresses: `id` is a pane id, or the
/// label of a popup as `browser_active_popup` gave it. Only a registered popup
/// label passes through, so no other window of the app can be named this way.
pub(crate) fn agent_webview_label(id: &str) -> String {
    if pane_popups().iter().any(|(label, _)| label == id) {
        id.to_string()
    } else {
        browser_label(id)
    }
}

/// The popup in front of pane `id`, if its page has one open. The agent's
/// `browser_*` reads and actions go to it: a sized `window.open` is a window of
/// its own, which the pane id alone does not reach.
// ENGINES: wkwebview, webview2, webkitgtk - a registry filled by `open_page_popup`, which all three engines reach through `on_new_window`.
#[tauri::command]
pub(crate) fn browser_active_popup(app: tauri::AppHandle, id: String) -> Option<String> {
    use tauri::Manager;
    newest_live_popup(&mut pane_popups(), &id, |label| app.get_webview(label).is_some())
}

/// Close a popup by its label, from the shell. The page's own `window.close()`
/// only closes the window where the redirect of `POPUP_CLOSE_JS` reached it.
// ENGINES: wkwebview, webview2, webkitgtk - a tauri window close, nothing engine specific, on a label `open_page_popup` registered.
#[tauri::command]
pub(crate) fn browser_close_popup(app: tauri::AppHandle, label: String) -> Result<(), String> {
    use tauri::Manager;
    if !pane_popups().iter().any(|(l, _)| *l == label) {
        return Err("no such popup".to_string());
    }
    let window = app.get_webview_window(&label).ok_or("no such popup")?;
    window.close().map_err(|e| e.to_string())?;
    pane_popups().retain(|(l, _)| *l != label);
    Ok(())
}

/// Whether a popup's navigation is the `close()` redirect above.
///
/// WebKit hands that redirect to the navigation handler percent-encoded,
/// `about:blank%23topics-popup-close` (measured with wry 0.57.1 on macOS 26),
/// so the exact comparison with `POPUP_CLOSE_URL` never matched there:
/// `window.close()` left the popup open on a white page after the login had
/// already reached the opener. Both spellings are accepted, nothing else is.
pub(crate) fn is_popup_close_url(url: &str) -> bool {
    url.replace("%23", "#") == POPUP_CLOSE_URL
}

/// What a page's `window.open` becomes, for a pane and for every popup it
/// opened: one policy, so a popup asked for by a popup behaves like one asked
/// for by the pane.
///
/// A popup used to be built with no new-window handler, and wry answers a
/// WKWebView without one with nil. A page living in a popup therefore got
/// `null` from `window.open`, and Google Identity Services logged "Failed to
/// open popup window ... Maybe blocked by the browser?" and stopped. Measured
/// on 2026-12-06 with this builder in a bare tauri 2.12.5 / wry 0.57.1 app:
/// "Sign in with Google" on login.coinbase.com opens Google's window from a
/// pane, and returns `null` from a popup.
///
/// `pane_label` is the pane at the root of the chain: an open without a size,
/// from the pane or from any popup below it, becomes a tab of that pane.
pub(crate) fn answer_new_window(
    app: &tauri::AppHandle,
    pane_label: &str,
    url: tauri::Url,
    features: tauri::webview::NewWindowFeatures,
) -> tauri::webview::NewWindowResponse<tauri::Wry> {
    let scheme = url.scheme();
    if scheme != "http" && scheme != "https" {
        return tauri::webview::NewWindowResponse::Deny;
    }
    if features.size().is_some() {
        return match open_page_popup(app, pane_label, url, features) {
            Some(window) => tauri::webview::NewWindowResponse::Create { window },
            None => tauri::webview::NewWindowResponse::Deny,
        };
    }
    if let Some(pane) = pane_id_from_label(pane_label) {
        if let Ok(mut v) = NEW_TAB_REQUESTS.lock() {
            // Bounded like every other per-pane queue here: a page in a popup
            // loop must not grow this without limit.
            if v.len() >= NEW_TAB_QUEUE_MAX {
                let overflow = v.len() + 1 - NEW_TAB_QUEUE_MAX;
                v.drain(0..overflow);
            }
            v.push(NewTabMsg { url: url.to_string(), pane_id: pane.to_string() });
        }
    }
    tauri::webview::NewWindowResponse::Deny
}

/// Camera and microphone requests from a site get the engine's own question.
/// Every webview that opens a site sets this: tests/unit/shell-permissions.test.ts
/// reads all of them.
///
/// `Default` is `WKPermissionDecision::Prompt` on WKWebView, and the engine's usual
/// behaviour on WebView2 and WebKitGTK. Topics' own windows set no handler on
/// purpose: dictation must not ask again at every start.
pub(crate) fn site_permission(
    _webview: tauri::Webview,
    _kind: tauri::webview::PermissionKind,
) -> tauri::webview::PermissionResponse {
    tauri::webview::PermissionResponse::Default
}

/// A `window.open` WITH a size is a popup, not a tab: it opens as a real
/// window, with the WebKit configuration of whoever asked for it, so that
/// `window.open()` does not return `null` and `opener.postMessage` arrives.
///
/// It used to become a tab like a `target=_blank`: the Google login of a site in
/// the pane (03/10, jevweb) completed in the tab, the opener page received
/// nothing, and GIS retried by opening more tabs (7 in 35 s).
/// A `_blank` without a size stays a tab: that is what Chrome does.
pub(crate) fn open_page_popup(
    app: &tauri::AppHandle,
    pane_label: &str,
    url: tauri::Url,
    features: tauri::webview::NewWindowFeatures,
) -> Option<tauri::WebviewWindow> {
    let label = format!(
        "page-popup-{}",
        POPUP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    );
    let title = url.host_str().unwrap_or("Topics").to_string();
    let closer = app.clone();
    let closing = label.clone();
    let nw_app = app.clone();
    let nw_pane = pane_label.to_string();
    // Built on `about:blank`, never on `url`: tauri skips its own navigation only
    // for that exact URL (tauri-runtime-wry, `url != "about:blank"`), and it is the
    // pattern the `on_new_window` docs show. With the real URL the shell loaded the
    // popup itself (WKWebView `loadRequest`, WebView2 `Navigate`, GTK `load_uri`)
    // while the engine was loading the opener's request into it: on WebView2 a
    // navigated webview is refused as `NewWindow`, and the page that asked lost
    // its opener. The Apple and Google login popups then stayed white and
    // `opener.postMessage` reached nobody (card 34f4f757). The engine loads
    // `url` itself once the window is handed back.
    let blank: tauri::Url = "about:blank".parse().ok()?;
    tauri::WebviewWindowBuilder::new(app, &label, tauri::WebviewUrl::External(blank))
        .title(title)
        .window_features(features)
        .initialization_script(POPUP_CLOSE_JS)
        .on_permission_request(site_permission)
        // The popup answers its own page's `window.open`: see `answer_new_window`.
        .on_new_window(move |url, features| answer_new_window(&nw_app, &nw_pane, url, features))
        .on_navigation(move |u| {
            if !is_popup_close_url(u.as_str()) {
                return true;
            }
            // Never close inside the navigation delegate: that would re-enter WebKit
            // halfway through a call. It is queued for the next turn.
            let app = closer.clone();
            let label = closing.clone();
            let _ = closer.run_on_main_thread(move || {
                if let Some(w) = tauri::Manager::get_webview_window(&app, &label) {
                    let _ = w.close();
                }
            });
            false
        })
        .build()
        .inspect(|_popup| {
            if let Some(pane) = pane_id_from_label(pane_label) {
                pane_popups().push((label.clone(), pane.to_string()));
                crate::browser_audio::apply(_popup.as_ref(), crate::browser_audio::is_muted(pane));
            }
            #[cfg(target_os = "macos")]
            install_page_dialogs(_popup.as_ref());
        })
        .map_err(|e| eprintln!("[browser_open] popup {label}: {e}"))
        .ok()
}

/// `alert`, `confirm` and `prompt` of a pane or of its popup: see `browser_dialogs`.
#[cfg(target_os = "macos")]
pub(crate) fn install_page_dialogs(wv: &tauri::Webview) {
    let _ = wv.with_webview(|platform| unsafe { crate::browser_dialogs::adopt(platform.inner().cast()) });
}

/// Drain the tabs `id`'s page asked to open. Empty is the normal answer.
// ENGINES: wkwebview, webview2, webkitgtk - a plain mutex drain, and the queue behind it is filled by the builder's `on_new_window`, which wry implements on all three engines (WryWebViewUIDelegate, NewWindowRequested, the webkitgtk create signal).
#[tauri::command]
pub(crate) fn browser_take_new_tabs(id: String) -> Vec<NewTabMsg> {
    match NEW_TAB_REQUESTS.lock() {
        Ok(mut v) => {
            let (mine, rest): (Vec<_>, Vec<_>) = v.drain(..).partition(|e| e.pane_id == id);
            *v = rest;
            mine
        }
        Err(_) => Vec::new(),
    }
}
