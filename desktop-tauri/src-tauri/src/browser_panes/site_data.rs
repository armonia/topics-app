//! Per-site data of a pane's store: list the records and forget a site.

use super::*;

/// A record of the store: the name of the WebKit silo and the data types it holds.
///
/// `displayName` is NOT the page's host: WebKit groups by registrable domain
/// (on `mail.google.com` the record is called `google.com` and covers all the
/// subdomains). It is the true name of the thing being deleted, so it is what
/// the dialog shows and what the removal gets back.
///
/// The shape is the same on all three platforms, because it is the contract
/// `browserForgetSite.ts` reads. Only where the records come from changes: on
/// macOS and Linux from the engine, on Windows from the cookies (see
/// [`cookie_domain_records`], which explains why there is nothing better).
#[derive(Serialize)]
pub(crate) struct SiteDataRecordJson {
    #[serde(rename = "displayName")]
    pub(crate) display_name: String,
    pub(crate) types: Vec<String>,
}

/// The record name given to a cookie domain: lowercase and without the leading
/// dot.
///
/// The dot in front (`.github.com`) is the jar's notation for "and its
/// subdomains", not a site name: leaving it, the dialog would list `github.com`
/// and `.github.com` as two different things, and the removal would find only
/// one.
//
// Only the WebView2 branch needs it, but it is NOT cfg-gated: it is a pure
// decision, and pure decisions are tried with `cargo test`, which on this machine
// compiles the macOS branch. A gate here would make it untestable exactly where
// it is written.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn cookie_record_name(domain: &str) -> String {
    domain.trim().trim_start_matches('.').to_ascii_lowercase()
}

/// The "per site" records that can be drawn from a list of cookie domains: one
/// per domain, with `cookies` as the only type.
///
/// It is the shape WebView2 allows, and it is not a shortcut: the SDK has NO
/// per-origin API. `ClearBrowsingData` takes kinds and applies them to the whole
/// profile, and the only thing that can be enumerated per site is the cookie
/// jar. So on Windows "forget this site" removes the SESSION and not the
/// localStorage, and the record says so: it lists `cookies` and nothing else,
/// because the rule is that exactly what was said is deleted.
///
/// No eTLD+1: the raw cookie domain is enough, because `matchSiteRecords` in the
/// client compares host and record name in both directions of the kinship.
/// Deriving the registrable domain would mean bringing in the Public Suffix List
/// for a gain the client already makes.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn cookie_domain_records(domains: &[String]) -> Vec<SiteDataRecordJson> {
    let mut names: Vec<String> = domains
        .iter()
        .map(|d| cookie_record_name(d))
        .filter(|d| !d.is_empty())
        .collect();
    names.sort();
    names.dedup();
    names
        .into_iter()
        .map(|display_name| SiteDataRecordJson {
            display_name,
            types: vec!["cookies".to_string()],
        })
        .collect()
}

/// The stable key of a `WKWebsiteDataType`, for the client.
///
/// The comparison is with the framework's symbols, not with literals of ours:
/// same reason as `cache_only_data_types`, a wrong literal would match nothing
/// and nobody would notice, while the link either holds or does not compile. A
/// type we do not know comes back with its raw name: the client puts it in the
/// "site data" pile instead of losing it.
#[cfg(target_os = "macos")]
pub(crate) unsafe fn site_data_type_key(t: crate::mac::id) -> String {
    use crate::mac::*;
    let known = known_data_types();
    for (constant, key) in known {
        let same: BOOL = msg_send![t, isEqual: constant];
        if same == YES {
            return key.to_string();
        }
    }
    nsobject_to_string(t)
}

/// Lists the records of the pane's store: `[{displayName, types:[…]}, …]`.
///
/// Async-objc bridge identical to `cookies_get_blocking` (the completion handler
/// of `fetchDataRecordsOfTypes:` runs ON MAIN, the result comes back on a
/// channel), so it must be called off the main thread.
///
/// Store and set of types are derived again INSIDE the handler instead of being
/// captured: they are autoreleased objects of the current turn, and the handler
/// arrives after that pool has been drained. The WKWebView, which lives as long
/// as the pane, is simply captured.
#[cfg(target_os = "macos")]
pub(crate) fn site_data_records_blocking(wv: &tauri::Webview) -> Result<String, String> {
    use std::sync::mpsc;
    use std::time::Duration;
    let (tx, rx) = mpsc::channel::<Result<String, String>>();
    wv.with_webview(move |platform| {
        use crate::mac::*;
        unsafe {
            let wk = platform.inner() as id; // WKWebView
            let config: id = msg_send![wk, configuration];
            let store: id = msg_send![config, websiteDataStore];
            let all: id = msg_send![class!(WKWebsiteDataStore), allWebsiteDataTypes];
            let handler = block2::RcBlock::new(move |records: id| {
                let mut out: Vec<SiteDataRecordJson> = Vec::new();
                if records != nil {
                    let count: usize = msg_send![records, count];
                    for i in 0..count {
                        let rec: id = msg_send![records, objectAtIndex: i];
                        if rec == nil {
                            continue;
                        }
                        let name: id = msg_send![rec, displayName];
                        let types: id = msg_send![rec, dataTypes];
                        let mut keys: Vec<String> = Vec::new();
                        if types != nil {
                            let list: id = msg_send![types, allObjects];
                            let n: usize = msg_send![list, count];
                            for j in 0..n {
                                let t: id = msg_send![list, objectAtIndex: j];
                                if t != nil {
                                    keys.push(site_data_type_key(t));
                                }
                            }
                        }
                        keys.sort();
                        out.push(SiteDataRecordJson {
                            display_name: nsobject_to_string(name),
                            types: keys,
                        });
                    }
                }
                let _ = tx.send(serde_json::to_string(&out).map_err(|e| e.to_string()));
            });
            let _: () = msg_send![store, fetchDataRecordsOfTypes: all, completionHandler: &*handler];
        }
    })
    .map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(8))
        .map_err(|_| "site data records timeout".to_string())?
}

/// Removes from the pane's store ONLY the records named as one of `names`, with
/// all their data types. Returns how many records it removed.
///
/// The filter is here and not in `removeDataOfTypes:modifiedSince:` because that
/// one is per store, and the store is per pane: it would use the hammer of
/// `browser_purge_data_store` for a per-site nail.
///
/// The names come from a `browser_site_data_records` the client has already
/// shown to the user: what was read is deleted, not "everything that looks like
/// that host". A record that appeared in the meantime is not in the list, so it
/// does not die by mistake.
#[cfg(target_os = "macos")]
pub(crate) fn forget_site_blocking(wv: &tauri::Webview, names: Vec<String>) -> Result<usize, String> {
    use std::sync::mpsc;
    use std::time::Duration;
    let (tx, rx) = mpsc::channel::<Result<usize, String>>();
    wv.with_webview(move |platform| {
        use crate::mac::*;
        unsafe {
            let wk = platform.inner() as id; // WKWebView
            let config: id = msg_send![wk, configuration];
            let store: id = msg_send![config, websiteDataStore];
            let all: id = msg_send![class!(WKWebsiteDataStore), allWebsiteDataTypes];
            let handler = block2::RcBlock::new(move |records: id| {
                let victims: id = msg_send![class!(NSMutableArray), array];
                let mut hit = 0usize;
                if records != nil {
                    let count: usize = msg_send![records, count];
                    for i in 0..count {
                        let rec: id = msg_send![records, objectAtIndex: i];
                        if rec == nil {
                            continue;
                        }
                        let name: id = msg_send![rec, displayName];
                        if names.contains(&nsobject_to_string(name)) {
                            let _: () = msg_send![victims, addObject: rec];
                            hit += 1;
                        }
                    }
                }
                if hit == 0 {
                    let _ = tx.send(Ok(0));
                    return;
                }
                // The current pool has not been drained yet: store and types are derived again
                // here and stay valid for the call.
                let config: id = msg_send![wk, configuration];
                let store: id = msg_send![config, websiteDataStore];
                let all: id = msg_send![class!(WKWebsiteDataStore), allWebsiteDataTypes];
                let tx_done = tx.clone();
                let done = block2::RcBlock::new(move || {
                    let _ = tx_done.send(Ok(hit));
                });
                let _: () = msg_send![store, removeDataOfTypes: all, forDataRecords: victims, completionHandler: &*done];
            });
            let _: () = msg_send![store, fetchDataRecordsOfTypes: all, completionHandler: &*handler];
        }
    })
    .map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(15))
        .map_err(|_| "forget site timeout".to_string())?
}

/// Lists what is in this pane's store, per site. JSON:
/// `[{"displayName":"github.com","types":["cookies","localStorage",…]}, …]`.
///
/// It is the "say first" half of the "Forget this site" command: without this
/// list the dialog would only say "I delete the data", which is the sentence that
/// gets a destructive command pressed once and never again.
///
/// Full parity on Linux (`WebsiteDataManager::fetch`). On Windows the list is
/// shorter and not by oversight: WebView2 has no per-origin API, so the records
/// are drawn from the cookies and carry only `cookies`. See
/// `cookie_domain_records`.
///
/// Async + spawn_blocking for the same reason as `browser_pane_get_cookies`
/// (completion handler on main; a synchronous command would block main).
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: WKWebsiteDataStore, then browser_win and browser_linux.
#[tauri::command]
pub(crate) async fn browser_site_data_records(app: tauri::AppHandle, id: String) -> Result<String, String> {
    let label = browser_label(&id);
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let wv = app
            .get_webview(&label)
            .ok_or_else(|| "no such browser pane".to_string())?;
        #[cfg(target_os = "macos")]
        {
            return site_data_records_blocking(&wv);
        }
        #[cfg(target_os = "windows")]
        {
            return crate::browser_win::site_data_records_blocking(&wv);
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            return crate::browser_linux::site_data_records_blocking(&wv);
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Forgets the sites named in `display_names`: session, cookies, data and cache
/// of their records, and nothing else. Returns how many records it removed.
///
/// ⚠️ DESTRUCTIVE AND IRREVERSIBLE, but per SITE: the pane's store stays, with
/// all the other sites in it. The sibling that throws away the whole store is
/// `browser_purge_data_store`, and it has one caller left (the reaper).
///
/// ON WINDOWS IT FORGETS LESS, and the dialog says so because the list it gets
/// carries only `cookies`: WebView2 has no per-origin API, so the session is
/// deleted and NOT the localStorage. macOS and Linux remove everything
/// (`WKWebsiteDataStore` / `WebsiteDataManager` can work per record).
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: WKWebsiteDataStore, then browser_win and browser_linux.
#[tauri::command]
pub(crate) async fn browser_forget_site(
    app: tauri::AppHandle,
    id: String,
    display_names: Vec<String>,
) -> Result<usize, String> {
    if display_names.is_empty() {
        return Ok(0);
    }
    let label = browser_label(&id);
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let wv = app
            .get_webview(&label)
            .ok_or_else(|| "no such browser pane".to_string())?;
        #[cfg(target_os = "macos")]
        {
            return forget_site_blocking(&wv, display_names);
        }
        #[cfg(target_os = "windows")]
        {
            return crate::browser_win::forget_site_blocking(&wv, display_names);
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            return crate::browser_linux::forget_site_blocking(&wv, display_names);
        }
    })
    .await
    .map_err(|e| e.to_string())?
}
