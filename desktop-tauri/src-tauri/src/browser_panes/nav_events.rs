//! What a pane reports about its navigation: load failures and the URL, title
//! and loading state, queued per pane and drained by the client.

use super::*;

// ── Navigation failures ──────────────────────────────────────────────────────
// wry 0.55 bridges no WKNavigationDelegate failure callback (its delegate class
// implements decidePolicy/didCommit/didFinish only), so a failed load left the
// pane silently on the previous page: nav "success" was a blind 700ms spinner
// client-side. We add `webView:didFailProvisionalNavigation:withError:` and
// `webView:didFailNavigation:withError:` to wry's delegate CLASS at runtime —
// class_addMethod, no swizzle needed since the selectors are verified absent —
// and queue the failures per pane, drained by the client's state poll exactly
// like the download queue above.
#[derive(Clone, Serialize)]
pub(crate) struct NavErrorMsg {
    pub(crate) url: String,
    pub(crate) description: String,
    pub(crate) code: i64,
    // When the failure was queued, epoch ms. The catch-up read after a hidden
    // period drops an entry older than the last navigation the client asked for
    // (`pickNavError`): a matching URL alone let "X fails, X reloads fine" light
    // the strip over a working page.
    pub(crate) at: u64,
    // Pane this failure belongs to — internal scoping only, like DownloadEventMsg.
    #[serde(skip)]
    pub(crate) pane_id: String,
}

pub(crate) static NAV_ERROR_EVENTS: std::sync::Mutex<Vec<NavErrorMsg>> = std::sync::Mutex::new(Vec::new());

/// Epoch ms for `NavErrorMsg::at`: the same clock the client's `Date.now()` reads.
pub(crate) fn nav_error_now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Our code for "we refused the navigation ourselves", which does not exist
/// among Cocoa's: NSURLErrorDomain lives between -998 and -1200,
/// WebKitErrorDomain between 100 and 204, so this collides with neither and the
/// client can recognise it without reading strings. The client-side twin is in
/// `client/src/components/Browser/navErrorMessage.ts`.
pub(crate) const NAV_ERR_SCHEME_REFUSED: i64 = -7001;

/// WKWebView pointer → pane id. The navigation delegate CLASS is shared by every
/// wry webview (main UI included), so the failure IMP must scope events to the
/// browser panes it knows; unmapped pointers are silently ignored.
#[cfg(target_os = "macos")]
pub(crate) fn nav_pane_by_webview() -> &'static std::sync::Mutex<std::collections::HashMap<usize, String>> {
    static M: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<usize, String>>> =
        std::sync::OnceLock::new();
    M.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

#[cfg(target_os = "macos")]
extern "C" fn nav_did_fail_imp(
    _this: &objc2::runtime::AnyObject,
    _sel: objc2::runtime::Sel,
    webview: *mut objc2::runtime::AnyObject,
    _navigation: *mut objc2::runtime::AnyObject,
    error: *mut objc2::runtime::AnyObject,
) {
    nav_record_failure(webview, error);
}

/// Shared body for both did-fail selectors: filter the benign codes every real
/// browser suppresses, then queue the failure for the owning pane's poll.
#[cfg(target_os = "macos")]
pub(crate) fn nav_record_failure(webview: *mut objc2::runtime::AnyObject, error: *mut objc2::runtime::AnyObject) {
    use crate::mac::*;
    let pane_id = match nav_pane_by_webview().lock() {
        Ok(g) => match g.get(&(webview as usize)) {
            Some(p) => p.clone(),
            None => return, // main UI webview / unknown — not ours
        },
        Err(_) => return,
    };
    unsafe {
        if error == nil {
            return;
        }
        let domain = ns_string_to_rust(msg_send![error, domain]);
        let code: i64 = msg_send![error, code];
        // NSURLErrorDomain -999 = cancelled (a newer navigation superseded this
        // one — fired on every rapid re-navigate); WebKitErrorDomain 102 = frame
        // load interrupted (a download took the navigation over); 204 = plugin
        // will handle load. None of these is a user-facing failure.
        if domain == "NSURLErrorDomain" && code == -999 {
            return;
        }
        if domain == "WebKitErrorDomain" && (code == 102 || code == 204) {
            return;
        }
        let description = ns_string_to_rust(msg_send![error, localizedDescription]);
        let user_info: id = msg_send![error, userInfo];
        let mut url = String::new();
        if user_info != nil {
            let key_ns = nsstring("NSErrorFailingURLStringKey");
            let key: id = objc2::rc::Retained::as_ptr(&key_ns) as id;
            let val: id = msg_send![user_info, objectForKey: key];
            if val != nil {
                url = ns_string_to_rust(val);
            }
        }
        if let Ok(mut v) = NAV_ERROR_EVENTS.lock() {
            // Bounded like DOWNLOAD_EVENTS: an unobserved pane must not leak.
            if v.len() >= 64 {
                let overflow = v.len() - 63;
                v.drain(0..overflow);
            }
            v.push(NavErrorMsg { url, description, code, at: nav_error_now_ms(), pane_id });
        }
    }
}

/// Register this pane's WKWebView in the pointer→pane map and, once per process,
/// add the two did-fail methods to wry's shared navigation-delegate class.
#[cfg(target_os = "macos")]
pub(crate) fn install_nav_failure_hook(wv: &tauri::Webview, pane_id: &str) {
    let pane = pane_id.to_string();
    let _ = wv.with_webview(move |platform| unsafe {
        use crate::mac::*;
        // Raw Objective-C runtime call to graft two methods onto wry's existing
        // navigation-delegate class. objc2 only exposes method-adding on its
        // `ClassBuilder` (for NEW classes); for an EXISTING class we bind the
        // libobjc symbol directly — it is always linked by the objc2 stack.
        extern "C" {
            fn class_addMethod(
                cls: *mut objc2::runtime::AnyClass,
                name: objc2::runtime::Sel,
                imp: *const std::ffi::c_void,
                types: *const std::os::raw::c_char,
            ) -> objc2::runtime::Bool;
        }
        let wk = platform.inner() as id;
        if wk == nil {
            return;
        }
        if let Ok(mut g) = nav_pane_by_webview().lock() {
            g.insert(wk as usize, pane.clone());
        }
        let delegate: id = msg_send![wk, navigationDelegate];
        if delegate == nil {
            return;
        }
        static INSTALL: std::sync::Once = std::sync::Once::new();
        INSTALL.call_once(|| {
            // If a future wry ever implements these selectors itself, adding
            // would need a swizzle instead — skip and keep wry's behaviour
            // rather than fight it (the client then simply sees no nav errors,
            // the pre-existing state).
            let responds: BOOL = msg_send![
                delegate,
                respondsToSelector: sel!(webView:didFailProvisionalNavigation:withError:)
            ];
            if responds != NO {
                return;
            }
            let cls: &Class = msg_send![delegate, class];
            let imp: extern "C" fn(&Object, Sel, id, id, id) = nav_did_fail_imp;
            let types = std::ffi::CString::new("v@:@@@").expect("static types str");
            let cls_ptr = cls as *const Class as *mut Class;
            class_addMethod(
                cls_ptr,
                sel!(webView:didFailProvisionalNavigation:withError:),
                std::mem::transmute(imp),
                types.as_ptr(),
            );
            class_addMethod(
                cls_ptr,
                sel!(webView:didFailNavigation:withError:),
                std::mem::transmute(imp),
                types.as_ptr(),
            );
        });
    });
}

/// Drain queued navigation failures for `id`'s pane — same scoped-drain contract
/// as browser_take_download_events. Non-macOS builds have no hook installed, so
/// the queue is simply always empty there.
// ENGINES: wkwebview - the did-fail delegate hook is objc, so only WKWebView ever fills this queue.
// ENGINES-GAP: webview2 - no navigation-failure hook is wired there, so a failed load is silent and an empty drain reads as no errors.
// ENGINES-GAP: webkitgtk - no load-failed hook is wired there, so a failed load is silent and an empty drain reads as no errors.
#[tauri::command]
pub(crate) fn browser_take_nav_errors(id: String) -> Vec<NavErrorMsg> {
    match NAV_ERROR_EVENTS.lock() {
        Ok(mut v) => {
            let (mine, rest): (Vec<_>, Vec<_>) = v.drain(..).partition(|e| e.pane_id == id);
            *v = rest;
            mine
        }
        Err(_) => Vec::new(),
    }
}

// ── Navigation state, straight from WebKit ───────────────────────────────────
// url/title/loading used to come from a JS eval every 800ms. That reads the
// PAGE, so it only ever worked on a page willing to answer: a hung host, a
// document mid-swap or a load that never committed left the toolbar showing the
// previous URL with a spinner that kept turning. It also lied about timing,
// because the poll saw a navigation up to 800ms after it happened.
//
// WKWebView already publishes all three as KVO-observable properties, so we
// observe `URL`, `title` and `loading` and let WebKit tell us. Same queue and
// scoped-drain contract as NAV_ERROR_EVENTS above, with one difference: this is
// STATE, not a log of events, so the queue keeps at most ONE entry per pane (the
// latest). A page that fires twenty KVO notifications during a load must not
// hand the client twenty stale drains to replay.
#[derive(Clone, Serialize)]
pub(crate) struct NavStateMsg {
    pub(crate) url: String,
    pub(crate) title: String,
    pub(crate) loading: bool,
    // Pane this state belongs to — internal scoping only, like NavErrorMsg.
    #[serde(skip)]
    pub(crate) pane_id: String,
}

pub(crate) static NAV_STATE_EVENTS: std::sync::Mutex<Vec<NavStateMsg>> = std::sync::Mutex::new(Vec::new());

/// The view's address and loading flag, read live for a caller that cannot ask
/// the page: a `sandbox` document refuses every script. Unlike
/// `browser_take_nav_state` it drains nothing, so the toolbar keeps its queue.
/// Async (off-main): `with_webview` hops to the main thread.
// ENGINES: wkwebview - URL and isLoading are read off the WKWebView.
// ENGINES-GAP: webview2 - not wired there, the command errors and the client keeps judging the load from script.
// ENGINES-GAP: webkitgtk - not wired there, the command errors and the client keeps judging the load from script.
#[tauri::command]
pub(crate) async fn browser_page_state(app: tauri::AppHandle, id: String) -> Result<NavStateMsg, String> {
    #[cfg(target_os = "macos")]
    {
        use tauri::Manager;
        let wv = app.get_webview(&browser_label(&id)).ok_or("no such browser pane")?;
        let pane = id;
        tauri::async_runtime::spawn_blocking(move || {
            let (tx, rx) = std::sync::mpsc::channel();
            wv.with_webview(move |platform| unsafe {
                use crate::mac::*;
                let wk = platform.inner() as id;
                if wk == nil {
                    return;
                }
                let url_obj: id = msg_send![wk, URL];
                let url = if url_obj == nil {
                    String::new()
                } else {
                    ns_string_to_rust(msg_send![url_obj, absoluteString])
                };
                let title = ns_string_to_rust(msg_send![wk, title]);
                let loading: BOOL = msg_send![wk, isLoading];
                let _ = tx.send(NavStateMsg { url, title, loading, pane_id: pane });
            })
            .map_err(|e| e.to_string())?;
            rx.recv_timeout(std::time::Duration::from_secs(2))
                .map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, id);
        Err("page state is not read on this engine".to_string())
    }
}

/// The shared observer instance, as a raw pointer. Teardown needs to reach the
/// exact object that registered, and it is the same one for every pane.
#[cfg(target_os = "macos")]
pub(crate) static NAV_STATE_OBSERVER: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// KVO callback for all three key paths. WebKit tells us WHICH key changed, but
/// we ignore it and re-read the whole triple off the webview: the three change
/// together during a load, and one read of the live object is cheaper and more
/// coherent than reassembling a consistent state from three notifications that
/// arrive separately.
#[cfg(target_os = "macos")]
extern "C" fn nav_state_observe_imp(
    _this: &objc2::runtime::AnyObject,
    _sel: objc2::runtime::Sel,
    _key_path: *mut objc2::runtime::AnyObject,
    object: *mut objc2::runtime::AnyObject,
    _change: *mut objc2::runtime::AnyObject,
    _context: *mut std::ffi::c_void,
) {
    nav_record_state(object);
}

/// Read the current URL/title/loading off `webview` and park it as the owning
/// pane's latest state. Unmapped pointers are ignored, exactly like the failure
/// path: the observer is only ever attached to browser panes, but the map stays
/// the single source of truth for "is this one of ours".
#[cfg(target_os = "macos")]
pub(crate) fn nav_record_state(webview: *mut objc2::runtime::AnyObject) {
    use crate::mac::*;
    if webview == nil {
        return;
    }
    let pane_id = match nav_pane_by_webview().lock() {
        Ok(g) => match g.get(&(webview as usize)) {
            Some(p) => p.clone(),
            None => return, // main UI webview / unknown — not ours
        },
        Err(_) => return,
    };
    unsafe {
        // `URL` is an NSURL, not an NSString, and absoluteString is the round-trip
        // the client's address bar expects. It is nil during teardown.
        let url_obj: id = msg_send![webview, URL];
        let url = if url_obj == nil {
            String::new()
        } else {
            ns_string_to_rust(msg_send![url_obj, absoluteString])
        };
        let title = ns_string_to_rust(msg_send![webview, title]);
        // The KVO key is `loading`; the getter is `isLoading`.
        let loading: BOOL = msg_send![webview, isLoading];
        // The live url, kept for the reuse branch of `browser_open` (see
        // BROWSER_PANE_URL). Empty means teardown, which is not a place.
        if !url.is_empty() {
            remember_pane_url(&browser_label(&pane_id), &url);
        }
        if let Ok(mut v) = NAV_STATE_EVENTS.lock() {
            let next = NavStateMsg { url, title, loading, pane_id: pane_id.clone() };
            // Coalesce: replace this pane's pending state instead of appending.
            // The queue is therefore bounded by the number of live panes, which is
            // why it needs none of the 64-entry eviction the event queues carry.
            match v.iter_mut().find(|e| e.pane_id == pane_id) {
                Some(slot) => *slot = next,
                None => v.push(next),
            }
        }
    }
}

/// WKWebView pointers we hold a KVO registration on.
///
/// The classic way to die here is an observed object that deallocates while
/// still observed («… was deallocated while key value observers were still
/// registered»), which raises inside AppKit where we cannot catch it. That
/// cannot happen to us, and it is worth writing down why rather than leaving the
/// next reader to worry about it: wry's `impl Drop for InnerWebView` calls
/// `self.webview.retain()`, incrementing the refcount while it tears down (a
/// deliberate use-after-free workaround, tauri-apps/wry#1733, still present on
/// 0.56 and on `dev`). The WKWebView is therefore never deallocated, by anyone,
/// including on window close.
///
/// So removal is hygiene, not a crash guard: it stops the callbacks for a pane
/// that is gone. The set is what makes both halves idempotent, which DOES matter
/// here, because browser_open reuses live webviews: without it a reused pane
/// would register a second time and need two removals.
#[cfg(target_os = "macos")]
pub(crate) fn nav_state_observed() -> &'static std::sync::Mutex<std::collections::HashSet<usize>> {
    static M: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<usize>>> =
        std::sync::OnceLock::new();
    M.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()))
}

/// Attach the KVO observer for `URL`/`title`/`loading` to this pane's WKWebView.
///
/// The observer is ONE shared process-wide instance of a class we declare
/// ourselves. A brand-new class, so ClassBuilder works here, unlike the failure
/// hook which had to graft methods onto a class wry already owns. It is never
/// released: it outlives every pane by construction, which is the cheapest way to
/// guarantee it is still alive whenever WebKit calls back.
#[cfg(target_os = "macos")]
pub(crate) fn install_nav_state_observer(wv: &tauri::Webview, pane_id: &str) {
    let pane = pane_id.to_string();
    let _ = wv.with_webview(move |platform| unsafe {
        use crate::mac::*;
        use objc2::runtime::ClassBuilder;
        let wk = platform.inner() as id;
        if wk == nil {
            return;
        }
        // Belt and braces: install_nav_failure_hook maps the pointer already, but
        // this hook must not depend on which of the two is called first.
        if let Ok(mut g) = nav_pane_by_webview().lock() {
            g.insert(wk as usize, pane.clone());
        }
        static PTR: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
        let class_ptr = *PTR.get_or_init(|| {
            let mut decl = ClassBuilder::new(c"TopicsNavStateObserver", class!(NSObject))
                .expect("register TopicsNavStateObserver");
            decl.add_method(
                sel!(observeValueForKeyPath:ofObject:change:context:),
                nav_state_observe_imp as extern "C" fn(_, _, _, _, _, _),
            );
            decl.register() as *const Class as usize
        });
        let observer = {
            let existing = NAV_STATE_OBSERVER.load(Ordering::SeqCst);
            if existing != 0 {
                existing as id
            } else {
                let cls = class_ptr as *const Class;
                let obs: id = msg_send![cls, new];
                NAV_STATE_OBSERVER.store(obs as usize, Ordering::SeqCst);
                obs
            }
        };
        // Registering the same observer twice for the same key path would need
        // two removals, and a pane that re-runs this (a reused webview) would
        // then leak one. The set is the guard.
        if let Ok(mut g) = nav_state_observed().lock() {
            if !g.insert(wk as usize) {
                return;
            }
        } else {
            return;
        }
        // NSKeyValueObservingOptionNew (0x01) | Initial (0x04). `Initial` fires the
        // callback once at registration, so a pane that never navigates again (a
        // restored tab, an agent-opened page that already finished loading) still
        // hands the client a first state instead of waiting for a change that
        // never comes.
        let options: usize = 0x01 | 0x04;
        for key in ["URL", "title", "loading"] {
            let key_ns = nsstring(key);
            let key_ptr: id = objc2::rc::Retained::as_ptr(&key_ns) as id;
            let _: () = msg_send![wk, addObserver: observer,
                                      forKeyPath: key_ptr,
                                      options: options,
                                      context: std::ptr::null_mut::<std::ffi::c_void>()];
        }
    });
}

/// Drop the KVO registration for every WKWebView mapped to `pane_id`. Must run
/// BEFORE the webview is closed — see nav_state_observed for what happens if it
/// does not.
#[cfg(target_os = "macos")]
pub(crate) fn remove_nav_state_observer(pane_id: &str) {
    use crate::mac::*;
    let observer = NAV_STATE_OBSERVER.load(Ordering::SeqCst) as id;
    if observer == nil {
        return; // no pane ever registered, so nothing can be observed
    }
    let ptrs: Vec<usize> = match nav_pane_by_webview().lock() {
        Ok(g) => g.iter().filter(|(_, v)| v.as_str() == pane_id).map(|(k, _)| *k).collect(),
        Err(_) => return,
    };
    // Only remove from pointers we actually registered on, and forget them in the
    // same pass so a second close is a no-op rather than an over-removal (which
    // raises just as loudly as a missing one).
    let live: Vec<usize> = match nav_state_observed().lock() {
        Ok(mut g) => ptrs.into_iter().filter(|p| g.remove(p)).collect(),
        Err(_) => return,
    };
    unsafe {
        for wk_ptr in live {
            let wk = wk_ptr as id;
            if wk == nil {
                continue;
            }
            for key in ["URL", "title", "loading"] {
                let key_ns = nsstring(key);
                let key_ptr: id = objc2::rc::Retained::as_ptr(&key_ns) as id;
                let _: () = msg_send![wk, removeObserver: observer, forKeyPath: key_ptr];
            }
        }
    }
}

/// Drain this pane's latest navigation state. Empty when nothing changed since
/// the last drain, and ALWAYS empty off macOS (no observer is installed there),
/// which is what keeps the client's eval poll load-bearing on other platforms.
// ENGINES: wkwebview - url, title and loading arrive by KVO, an objc observer only WKWebView has.
// ENGINES-GAP: webview2 - no KVO equivalent is wired, the client falls back to its page poll for url, title and loading.
// ENGINES-GAP: webkitgtk - no KVO equivalent is wired, the client falls back to its page poll for url, title and loading.
#[tauri::command]
pub(crate) fn browser_take_nav_state(id: String) -> Vec<NavStateMsg> {
    match NAV_STATE_EVENTS.lock() {
        Ok(mut v) => {
            let (mine, rest): (Vec<_>, Vec<_>) = v.drain(..).partition(|e| e.pane_id == id);
            *v = rest;
            mine
        }
        Err(_) => Vec::new(),
    }
}
