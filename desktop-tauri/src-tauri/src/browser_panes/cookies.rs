//! The pane's cookie jar, read and written as Playwright storageState cookies.

use super::*;

// ── Cookies (WKHTTPCookieStore) ──────────────────────────────────────────────
// Read/write the pane's cookie jar so the server's save_state / load_state /
// import_chrome tools work on the NATIVE pane (they speak Playwright
// storageState JSON — server/browser-login-state.ts StorageCookie). WKWebView
// has no CDP; the jar is `webview.configuration.websiteDataStore.httpCookieStore`
// (the pane's OWN isolated store when opened with `isolate`, the shared default
// store otherwise — so on non-isolated panes a set_cookies leaks into every
// other non-isolated pane; documented semantics, not a bug). Unlike
// document.cookie this reaches httpOnly cookies too.

/// Playwright storageState cookie — the wire shape both new cookie commands
/// speak (matches server/browser-login-state.ts `StorageCookie`).
/// `expires`: epoch seconds, -1 (or absent) = session cookie.
#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct CookieJson {
    pub(crate) name: String,
    pub(crate) value: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) domain: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) expires: Option<f64>,
    #[serde(rename = "httpOnly", skip_serializing_if = "Option::is_none")]
    pub(crate) http_only: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) secure: Option<bool>,
    #[serde(rename = "sameSite", skip_serializing_if = "Option::is_none")]
    pub(crate) same_site: Option<String>,
}

/// NSString (or any NSObject via `description`) → Rust String. nil → "".
/// SAFETY: `obj` must be nil or a valid ObjC object.
#[cfg(target_os = "macos")]
pub(crate) unsafe fn nsobject_to_string(obj: *mut objc2::runtime::AnyObject) -> String {
    use crate::mac::*;
    use std::ffi::CStr;
    use std::os::raw::c_char;
    if obj == nil {
        return String::new();
    }
    let desc: *mut objc2::runtime::AnyObject = msg_send![obj, description];
    let c: *const c_char = msg_send![desc, UTF8String];
    if c.is_null() { String::new() } else { CStr::from_ptr(c).to_string_lossy().into_owned() }
}

/// `[dict setObject:<NSString val> forKey:<NSString key>]` — property-dict helper
/// for `NSHTTPCookie cookieWithProperties:`. SAFETY: `dict` must be a valid
/// NSMutableDictionary.
#[cfg(target_os = "macos")]
pub(crate) unsafe fn ns_dict_set_str(dict: *mut objc2::runtime::AnyObject, key: &str, val: &str) {
    use crate::mac::*;
    let k_ns = nsstring(key);
    let k: id = objc2::rc::Retained::as_ptr(&k_ns) as id;
    let v_ns = nsstring(val);
    let v: id = objc2::rc::Retained::as_ptr(&v_ns) as id;
    let _: () = msg_send![dict, setObject: v, forKey: k];
}

/// Dump the pane's WKHTTPCookieStore as storageState-cookie JSON (a serialized
/// `Vec<CookieJson>`). Same async-objc bridge as `eval_js_blocking`: the
/// `getAllCookies:` completion handler runs ON MAIN, its result crosses back on
/// a channel — so this MUST be called off-main (see browser_eval_js's rationale).
#[cfg(target_os = "macos")]
pub(crate) fn cookies_get_blocking(wv: &tauri::Webview) -> Result<String, String> {
    use std::sync::mpsc;
    use std::time::Duration;
    let (tx, rx) = mpsc::channel::<Result<String, String>>();
    wv.with_webview(move |platform| {
        use crate::mac::*;
        unsafe {
            let wk = platform.inner() as id; // WKWebView
            let config: id = msg_send![wk, configuration];
            let store: id = msg_send![config, websiteDataStore];
            let jar: id = msg_send![store, httpCookieStore];
            let tx2 = tx.clone();
            let handler = block2::RcBlock::new(move |cookies: id| {
                let mut list: Vec<CookieJson> = Vec::new();
                if cookies != nil {
                    let count: usize = msg_send![cookies, count];
                    for i in 0..count {
                        let c: id = msg_send![cookies, objectAtIndex: i];
                        if c == nil {
                            continue;
                        }
                        let name: id = msg_send![c, name];
                        let value: id = msg_send![c, value];
                        let domain: id = msg_send![c, domain];
                        let path: id = msg_send![c, path];
                        // nil expiresDate = session cookie → Playwright's -1.
                        let exp: id = msg_send![c, expiresDate];
                        let expires: f64 = if exp == nil {
                            -1.0
                        } else {
                            msg_send![exp, timeIntervalSince1970]
                        };
                        let secure: BOOL = msg_send![c, isSecure];
                        let http_only: BOOL = msg_send![c, isHTTPOnly];
                        // sameSitePolicy: NSString @"lax"/@"strict", nil = no
                        // restriction → storageState's "None".
                        let ss: id = msg_send![c, sameSitePolicy];
                        let same_site = if ss == nil {
                            "None".to_string()
                        } else {
                            match nsobject_to_string(ss).to_ascii_lowercase().as_str() {
                                "lax" => "Lax".to_string(),
                                "strict" => "Strict".to_string(),
                                _ => "None".to_string(),
                            }
                        };
                        list.push(CookieJson {
                            name: nsobject_to_string(name),
                            value: nsobject_to_string(value),
                            domain: Some(nsobject_to_string(domain)),
                            path: Some(nsobject_to_string(path)),
                            expires: Some(expires),
                            http_only: Some(http_only == YES),
                            secure: Some(secure == YES),
                            same_site: Some(same_site),
                        });
                    }
                }
                let _ = tx2.send(serde_json::to_string(&list).map_err(|e| e.to_string()));
            });
            let _: () = msg_send![jar, getAllCookies: &*handler];
        }
    })
    .map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(8))
        .map_err(|_| "get cookies timeout".to_string())?
}

/// Message channel for cookies_set_blocking: the with_webview closure first
/// reports how many cookies were valid vs skipped, then one Done per
/// `setCookie:completionHandler:` completion. All sends happen on the main
/// thread in program order, so Counts always arrives first.
#[cfg(target_os = "macos")]
pub(crate) enum CookieSetMsg {
    Counts { set: usize, skipped: usize },
    Done,
}

/// An `NSHTTPCookie`, or nil when Foundation refuses it.
/// SAFETY: call inside an autorelease pool; the object is autoreleased.
#[cfg(target_os = "macos")]
pub(crate) unsafe fn native_cookie(ck: &CookieJson) -> *mut objc2::runtime::AnyObject {
    use crate::mac::*;
    // NSHTTPCookie needs Domain (we never pass OriginURL).
    let Some(domain) = ck.domain.as_deref().filter(|d| !d.is_empty()) else {
        return nil;
    };
    let props: id = msg_send![class!(NSMutableDictionary), dictionary];
    ns_dict_set_str(props, "Name", &ck.name);
    ns_dict_set_str(props, "Value", &ck.value);
    ns_dict_set_str(props, "Domain", domain);
    ns_dict_set_str(props, "Path", ck.path.as_deref().filter(|p| !p.is_empty()).unwrap_or("/"));
    // expires <= 0 (Playwright -1) = session cookie → omit Expires.
    if let Some(exp) = ck.expires.filter(|e| *e > 0.0) {
        let date: id = msg_send![class!(NSDate), dateWithTimeIntervalSince1970: exp];
        let k_ns = nsstring("Expires");
        let k: id = objc2::rc::Retained::as_ptr(&k_ns) as id;
        let _: () = msg_send![props, setObject: date, forKey: k];
    }
    // NSHTTPCookieSecure: PRESENCE of any value marks the cookie secure.
    if ck.secure == Some(true) {
        ns_dict_set_str(props, "Secure", "TRUE");
    }
    if ck.http_only == Some(true) {
        ns_dict_set_str(props, "HttpOnly", "TRUE");
    }
    // NSHTTPCookieSameSitePolicy (@"SameSite"): lowercase "lax"/"strict";
    // "None"/absent = unrestricted → omit the key.
    match ck.same_site.as_deref() {
        Some("Lax") => ns_dict_set_str(props, "SameSite", "lax"),
        Some("Strict") => ns_dict_set_str(props, "SameSite", "strict"),
        _ => {}
    }
    msg_send![class!(NSHTTPCookie), cookieWithProperties: props]
}

/// Inject storageState cookies into the pane's WKHTTPCookieStore. Builds each
/// `NSHTTPCookie cookieWithProperties:` from the documented literal keys
/// ("Name"/"Value"/"Domain"/"Path"/"Expires"/"Secure"); httpOnly rides the
/// UNDOCUMENTED "HttpOnly" key (works in practice — Cordova/Capacitor rely on
/// it — worst case the cookie lands non-httpOnly, which still authenticates).
/// Cookies with no domain, or that NSHTTPCookie rejects (nil), are counted as
/// skipped. Returns `{"set":n,"skipped":m}`. Off-main only (main-thread
/// completion handlers, same as cookies_get_blocking).
#[cfg(target_os = "macos")]
pub(crate) fn cookies_set_blocking(wv: &tauri::Webview, cookies: Vec<CookieJson>) -> Result<String, String> {
    use std::sync::mpsc;
    use std::time::Duration;
    let (tx, rx) = mpsc::channel::<CookieSetMsg>();
    wv.with_webview(move |platform| {
        use crate::mac::*;
        unsafe {
            let wk = platform.inner() as id; // WKWebView
            let config: id = msg_send![wk, configuration];
            let store: id = msg_send![config, websiteDataStore];
            let jar: id = msg_send![store, httpCookieStore];
            let mut natives: Vec<id> = Vec::new();
            let mut skipped = 0usize;
            for ck in &cookies {
                let cookie = native_cookie(ck);
                if cookie == nil {
                    skipped += 1;
                } else {
                    natives.push(cookie);
                }
            }
            let _ = tx.send(CookieSetMsg::Counts { set: natives.len(), skipped });
            for c in natives {
                let tx2 = tx.clone();
                let done = block2::RcBlock::new(move || {
                    let _ = tx2.send(CookieSetMsg::Done);
                });
                let _: () = msg_send![jar, setCookie: c, completionHandler: &*done];
            }
        }
    })
    .map_err(|e| e.to_string())?;
    let (set, skipped) = match rx.recv_timeout(Duration::from_secs(8)) {
        Ok(CookieSetMsg::Counts { set, skipped }) => (set, skipped),
        Ok(CookieSetMsg::Done) | Err(_) => return Err("set cookies timeout".to_string()),
    };
    for _ in 0..set {
        if rx.recv_timeout(Duration::from_secs(8)).is_err() {
            return Err("set cookies timeout".to_string());
        }
    }
    Ok(format!("{{\"set\":{set},\"skipped\":{skipped}}}"))
}

/// Every cookie of the store a pane is on. Stays inside the shell: what leaves it
/// is `browser_pane_get_cookies`.
fn pane_jar(app: &tauri::AppHandle, label: &str) -> Result<Vec<CookieJson>, String> {
    use tauri::Manager;
    let wv = app
        .get_webview(label)
        .ok_or_else(|| "no such browser pane".to_string())?;
    #[cfg(target_os = "macos")]
    let raw = cookies_get_blocking(&wv)?;
    #[cfg(target_os = "windows")]
    let raw = crate::browser_win::cookies_get_blocking(&wv)?;
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    let raw = crate::browser_linux::cookies_get_blocking(&wv)?;
    serde_json::from_str(&raw).map_err(|e| e.to_string())
}

/// The cookies OF THE OPEN SITE, as storageState-cookie JSON (stringified
/// `[{name,value,domain,path,expires,httpOnly,secure,sameSite}, …]`) — feeds
/// save_state / import_chrome dry-run diffs for the native pane. Async +
/// spawn_blocking for the SAME reason as browser_eval_js (main-thread
/// completion handler; a sync command would deadlock main → frozen app).
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: WKWebView inline, then browser_win and browser_linux.
#[tauri::command]
pub(crate) async fn browser_pane_get_cookies(app: tauri::AppHandle, id: String) -> Result<String, String> {
    let label = browser_label(&id);
    tauri::async_runtime::spawn_blocking(move || {
        let site = last_pane_url(&label).and_then(|url| site_of_url(&url));
        let mut jar = pane_jar(&app, &label)?;
        jar.retain(|c| belongs_to(c.domain.as_deref(), site.as_deref()));
        serde_json::to_string(&jar).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Inject storageState cookies into the pane's jar (load_state / import_chrome
/// for the native pane). Returns `{"set":n,"skipped":m}`. Async + spawn_blocking
/// — see browser_pane_get_cookies.
///
/// `keep_signed_in` is for a saved state laid without anyone asking (the shared
/// session handing back to the pane): it can be weeks old, and on the person's
/// profile it would sign them out of that site in every tab. Sites with a sign-in
/// already there are left out.
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: WKWebView inline, then browser_win and browser_linux.
#[tauri::command]
pub(crate) async fn browser_pane_set_cookies(
    app: tauri::AppHandle,
    id: String,
    mut cookies: Vec<CookieJson>,
    keep_signed_in: Option<bool>,
) -> Result<String, String> {
    let label = browser_label(&id);
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        if keep_signed_in == Some(true) && pane_profile(&app, &id) == Profile::Person {
            let taken: std::collections::HashSet<String> = pane_jar(&app, &label)?
                .iter()
                .filter(|c| c.http_only == Some(true))
                .filter_map(|c| c.domain.as_deref().map(site_of))
                .collect();
            cookies.retain(|c| !c.domain.as_deref().is_some_and(|d| taken.contains(&site_of(d))));
        }
        let wv = app
            .get_webview(&label)
            .ok_or_else(|| "no such browser pane".to_string())?;
        #[cfg(target_os = "macos")]
        {
            return cookies_set_blocking(&wv, cookies);
        }
        #[cfg(target_os = "windows")]
        {
            return crate::browser_win::cookies_set_blocking(&wv, cookies);
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            return crate::browser_linux::cookies_set_blocking(&wv, cookies);
        }
    })
    .await
    .map_err(|e| e.to_string())?
}
