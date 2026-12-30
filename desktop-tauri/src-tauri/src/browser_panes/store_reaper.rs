//! Stores nobody claims any more: the reapers, and the one-time import of the
//! sign-ins of the old stores.

use super::*;

/// The long-tail reaper: removes WHOLE the stores that no pane claims any more
/// and that nobody has touched for `max_age_days` days.
///
/// It is the second half of the policy: since closing keeps the login, stores no
/// longer go away by themselves, and without a sweeper the disk would grow for
/// ever. But "old" alone is not enough of a permit: the site you open twice a
/// year is exactly the one you do NOT want to log into again. Two conditions are
/// needed together:
///
///   1. ORPHAN: `keep_ids` is the list of contextIds that still have a pane, and
///      the client sends it, being the only one that has it whole (its pane
///      store is synced across devices, so it covers the panes open on the phone
///      too). A store in the list is untouchable at ANY age.
///   2. IDLE: no file of it modified for `max_age_days` days.
///
/// `max_age_days` has a floor of 7 days (`MIN_REAP_AGE_DAYS`): if one day a
/// caller passed 0 by mistake, the worst it could do is remove orphan stores
/// idle for a week, not empty the browser.
///
/// Returns how many stores it removed.
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: store identifiers on WKWebView, pane directories elsewhere.
#[tauri::command]
pub(crate) fn browser_reap_data_stores(
    app: tauri::AppHandle,
    keep_ids: Vec<String>,
    max_age_days: u64,
) -> Result<usize, String> {
    no_abort("browser_reap_data_stores", move || {
        #[cfg(target_os = "macos")]
        {
            let dir = match website_data_store_dir() {
                Some(d) => d,
                None => return Ok(0),
            };
            let victims = stale_store_uuids(&dir, &keep_ids, max_age_days, std::time::SystemTime::now());
            let n = victims.len();
            for uuid_str in victims {
                let bytes = match uuid_bytes_from_str(&uuid_str) {
                    Some(b) => b,
                    None => continue,
                };
                let name = uuid_str.clone();
                let _ = app.run_on_main_thread(move || unsafe {
                    use crate::mac::*;
                    let cls = class!(WKWebsiteDataStore);
                    let sel = sel!(removeDataStoreForIdentifier:completionHandler:);
                    let responds: BOOL = msg_send![cls, respondsToSelector: sel];
                    if responds != YES {
                        return;
                    }
                    let uuid_alloc: id = msg_send![class!(NSUUID), alloc];
                    let uuid: id = msg_send![uuid_alloc, initWithUUIDBytes: bytes.as_ptr()];
                    if uuid == nil {
                        return;
                    }
                    let handler = block2::RcBlock::new(move |err: id| {
                        if err != nil {
                            let desc: id = msg_send![err, localizedDescription];
                            eprintln!(
                                "[browser_reap_data_stores] {}: {}",
                                name,
                                nsobject_to_string(desc)
                            );
                        }
                    });
                    let _: () = msg_send![cls, removeDataStoreForIdentifier: uuid, completionHandler: &*handler];
                });
            }
            Ok(n)
        }
        #[cfg(not(target_os = "macos"))]
        {
            // Off macOS the store IS a folder (see `pane_store_dir`), so here the reaper is
            // pure filesystem: same decision, same two permits, and a `remove_dir_all` in
            // place of the WebKit call.
            let dir = match pane_store_root(&app) {
                Some(d) => d,
                None => return Ok(0),
            };
            let victims =
                stale_store_uuids(&dir, &keep_ids, max_age_days, std::time::SystemTime::now());
            let n = victims.len();
            // The removal goes to a worker because this command is synchronous, that is it
            // runs on the main thread, and a `remove_dir_all` over stores of hundreds of
            // megabytes shows there. The number returned is how many stores were CONDEMNED,
            // exactly as on the macOS branch: there too someone else deletes, and nobody
            // waits.
            tauri::async_runtime::spawn_blocking(move || {
                for uuid_str in victims {
                    let path = dir.join(&uuid_str);
                    if let Err(e) = std::fs::remove_dir_all(&path) {
                        eprintln!("[browser_reap_data_stores] {uuid_str}: {e}");
                    }
                }
            });
            Ok(n)
        }
    })
}

/// LEVEL 1 of the cleanup of closed browsers' data: empties only the CACHE of
/// the stores that no pane claims any more and that nobody has touched for
/// `max_age_days` days, and keeps their logins (cookies, local storage, session
/// storage, IndexedDB).
///
/// It picks the stores exactly like `browser_reap_data_stores` (same
/// `stale_store_uuids`, same two permissions: orphan AND idle, same floor of
/// `MIN_REAP_AGE_DAYS`) and removes exactly what `browser_purge_cache` removes
/// when a pane closes (`CACHE_DATA_TYPE_KEYS`).
///
/// A NEW COMMAND, NOT A MODE ARGUMENT OF THE OLD ONE, ON PURPOSE: an older shell
/// ignores an argument it does not know and would remove whole stores, while a
/// command it does not know fails, and the client then removes nothing.
///
/// Returns how many stores it asked WebKit to empty.
///
/// Outside macOS this is a no-op for now (level 1 does nothing there): a store
/// is a directory per pane (`pane_store_dir`), but its cache can only be emptied
/// through a live webview (WebView2 `ClearBrowsingData`, WebKitGTK
/// `WebsiteDataManager`), and the stores this command is for have no webview.
// ENGINES: wkwebview - a store without a webview is reachable by identifier only, through WKWebsiteDataStore.
// ENGINES-GAP: webview2 - the cache of a profile can be cleared only through a live webview (ClearBrowsingData), and a store this command is for has none, so it returns 0 and level 1 does nothing there.
// ENGINES-GAP: webkitgtk - the cache of a store can be cleared only through a live webview (WebsiteDataManager), and a store this command is for has none, so it returns 0 and level 1 does nothing there.
#[tauri::command]
pub(crate) fn browser_reap_store_caches(
    app: tauri::AppHandle,
    keep_ids: Vec<String>,
    max_age_days: u64,
) -> Result<usize, String> {
    no_abort("browser_reap_store_caches", move || {
        #[cfg(target_os = "macos")]
        {
            let dir = match website_data_store_dir() {
                Some(d) => d,
                None => return Ok(0),
            };
            let victims = stale_store_uuids(&dir, &keep_ids, max_age_days, std::time::SystemTime::now());
            let n = victims.len();
            for uuid_str in victims {
                let bytes = match uuid_bytes_from_str(&uuid_str) {
                    Some(b) => b,
                    None => continue,
                };
                let _ = app.run_on_main_thread(move || unsafe {
                    empty_store_cache(bytes, uuid_str);
                });
            }
            Ok(n)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (&app, &keep_ids, max_age_days);
            Ok(0)
        }
    })
}

/// Brings the sign-ins of the stores each tab had into the person's profile, once,
/// at the first launch that has the profile. The old stores are read as files and
/// stay as they are; tabs that own one go on using it. Leaves a list of site names
/// and counts beside the stores, never a value.
// ENGINES: wkwebview - the cookie files are WebKit's.
// ENGINES-GAP: webview2 - the cookies of an old profile are encrypted and need a live webview each, so the person's profile starts empty there.
// ENGINES-GAP: webkitgtk - the cookie jar is a different file, so the person's profile starts empty there.
#[cfg(target_os = "macos")]
pub(crate) fn import_sign_ins(app: &tauri::AppHandle) {
    // Next to the stores it is about, which a run from source has apart.
    let Some(root) = website_data_store_dir() else { return };
    let done = root.with_file_name("browser-profile-import.json");
    if done.exists() {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let shared = SHARED_STORES.map(pane_store_dir_name);
        let stores = read_stores(&root, &shared);
        let _ = app.run_on_main_thread(move || unsafe {
            lay_sign_ins(data_store_uuid_for(SHARED_STORES[0]), stores, move |report| {
                let text = serde_json::to_string_pretty(&report).unwrap_or_default();
                let folder = done.parent().map_or(Ok(()), std::fs::create_dir_all);
                if let Err(e) = folder.and_then(|()| std::fs::write(&done, text)) {
                    eprintln!("[browser_profile] import list not written: {e}");
                }
            });
        });
    });
}

/// Puts what `plan_import` picks into the store named by `uuid`, then hands over
/// the list. Main thread; the answers of WebKit arrive there too.
#[cfg(target_os = "macos")]
pub(crate) unsafe fn lay_sign_ins(uuid: [u8; 16], stores: Vec<Vec<StoredCookie>>, done: impl Fn(serde_json::Value) + 'static) {
    use crate::mac::*;
    let cls = class!(WKWebsiteDataStore);
    let responds: BOOL = msg_send![cls, respondsToSelector: sel!(dataStoreForIdentifier:)];
    if responds != YES {
        return;
    }
    let alloc: id = msg_send![class!(NSUUID), alloc];
    let ident: id = msg_send![alloc, initWithUUIDBytes: uuid.as_ptr()];
    let store: id = msg_send![cls, dataStoreForIdentifier: ident];
    let jar: id = msg_send![store, httpCookieStore];
    let _: id = msg_send![jar, retain];
    let _: id = msg_send![store, retain];
    let stores = std::cell::RefCell::new(stores);
    let done = std::rc::Rc::new(done);
    let handler = block2::RcBlock::new(move |cookies: id| {
        let mut already = std::collections::HashSet::new();
        let count: usize = if cookies == nil { 0 } else { msg_send![cookies, count] };
        for i in 0..count {
            let c: id = msg_send![cookies, objectAtIndex: i];
            let domain: id = msg_send![c, domain];
            already.insert(site_of(&nsobject_to_string(domain)));
        }
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64());
        let plan = plan_import(stores.take(), &already, now);
        let report = serde_json::json!({
            "at": now as u64,
            "sites": plan.iter().map(|s| serde_json::json!({ "site": s.site, "stores": s.stores, "cookies": s.cookies.len() })).collect::<Vec<_>>(),
        });
        let natives: Vec<id> = plan.into_iter().flat_map(|s| s.cookies).map(|c| native_cookie(&stored_to_json(c))).filter(|c| *c != nil).collect();
        if natives.is_empty() {
            done(report);
            return;
        }
        let left = std::rc::Rc::new(std::cell::Cell::new(natives.len()));
        for c in natives {
            let (left, done, report) = (left.clone(), done.clone(), report.clone());
            let laid = block2::RcBlock::new(move || {
                left.set(left.get() - 1);
                if left.get() == 0 {
                    done(report.clone());
                    // The file is written by the network process a moment later: the
                    // store is held until then, for the life of the app.
                }
            });
            let _: () = msg_send![jar, setCookie: c, completionHandler: &*laid];
        }
    });
    let _: () = msg_send![jar, getAllCookies: &*handler];
}

#[cfg(target_os = "macos")]
fn stored_to_json(c: StoredCookie) -> CookieJson {
    CookieJson {
        name: c.name,
        value: c.value,
        domain: Some(c.domain),
        path: Some(c.path),
        expires: Some(c.expires),
        http_only: Some(c.http_only),
        secure: Some(c.secure),
        same_site: c.same_site.map(str::to_string),
    }
}

/// Pavimento sull'età del reaper — vedi `browser_reap_data_stores`.
pub(crate) const MIN_REAP_AGE_DAYS: u64 = 7;

/// The folder where WebKit keeps the stores by identifier.
///
/// The subfolder is named after the bundle identifier when the app is packaged
/// and after the process when it runs from `cargo run`: it asks NSBundle instead
/// of guessing, or in development the reaper would sweep the installed app's
/// folder (or the other way round).
#[cfg(target_os = "macos")]
pub(crate) fn website_data_store_dir() -> Option<std::path::PathBuf> {
    use crate::mac::*;
    let name = unsafe {
        let bundle: id = msg_send![class!(NSBundle), mainBundle];
        let ident: id = if bundle == nil { nil } else { msg_send![bundle, bundleIdentifier] };
        if ident != nil {
            nsobject_to_string(ident)
        } else {
            let pi: id = msg_send![class!(NSProcessInfo), processInfo];
            let pn: id = if pi == nil { nil } else { msg_send![pi, processName] };
            if pn == nil {
                return None;
            }
            nsobject_to_string(pn)
        }
    };
    if name.is_empty() {
        return None;
    }
    let home = std::env::var_os("HOME")?;
    Some(
        std::path::PathBuf::from(home)
            .join("Library/WebKit")
            .join(name)
            .join("WebsiteDataStore"),
    )
}

/// Which stores are to be removed: orphan AND idle. Kept apart from the shell
/// that deletes so it can be tried on a fake folder: the decision IS the risky
/// part, the engine call is not.
///
/// It holds on every platform: there is not a line of ObjC in here, and the
/// folders are named the same way everywhere (`pane_store_dir_name`).
/// Only the root changes, and the caller passes it.
pub(crate) fn stale_store_uuids(
    dir: &std::path::Path,
    keep_ids: &[String],
    max_age_days: u64,
    now: std::time::SystemTime,
) -> Vec<String> {
    // An empty keep list makes every store an orphan. No caller sends one on
    // purpose (the client stops before the call), so here it reads as a list
    // that went wrong: both commands pass through this, and nothing is picked.
    if keep_ids.is_empty() {
        return Vec::new();
    }
    let age = std::time::Duration::from_secs(max_age_days.max(MIN_REAP_AGE_DAYS) * 86_400);
    let keep: std::collections::HashSet<String> =
        keep_ids.iter().map(String::as_str).chain(SHARED_STORES).map(pane_store_dir_name).collect();
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return Vec::new(),
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if uuid_bytes_from_str(&name).is_none() {
            continue; // not a store by identifier: not ours.
        }
        if keep.contains(&name) {
            continue; // a pane claims it: untouchable at any age.
        }
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        // The mtime of the root folder does not move when a file changes deep inside
        // `Origins/`: take the MOST RECENT between the root and its direct children
        // (Cookies/, NetworkCache/, Origins/…). One level is enough not to declare a
        // live store idle, and costs one readdir.
        let Some(touched) = newest_mtime_shallow(&path) else {
            continue; // an age that cannot be read is not an old age.
        };
        match now.duration_since(touched) {
            Ok(elapsed) if elapsed >= age => out.push(name),
            _ => {}
        }
    }
    out.sort();
    out
}

/// The most recent mtime between a folder and its direct children.
///
/// `None` when any of those mtimes cannot be read: the folder's, the listing
/// of its children, or one child's. It used to fall back to UNIX_EPOCH for the
/// folder and to skip the child, which reads an unknown age as an old one and
/// errs toward deleting. An unknown age now keeps the store.
pub(crate) fn newest_mtime_shallow(path: &std::path::Path) -> Option<std::time::SystemTime> {
    let mut newest = std::fs::metadata(path).and_then(|m| m.modified()).ok()?;
    for child in std::fs::read_dir(path).ok()? {
        let m = child.and_then(|c| c.metadata()).and_then(|m| m.modified()).ok()?;
        if m > newest {
            newest = m;
        }
    }
    Some(newest)
}

/// The 16 bytes of a UUID written `8-4-4-4-12`, or `None` when it is not one.
pub(crate) fn uuid_bytes_from_str(s: &str) -> Option<[u8; 16]> {
    let hex: String = s.chars().filter(|c| *c != '-').collect();
    if hex.len() != 32 || s.len() != 36 || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = [0u8; 16];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

/// The inverse: the 16 bytes in the lowercase `8-4-4-4-12` form WebKit uses to
/// name the store's folder.
pub(crate) fn uuid_str_from_bytes(b: &[u8; 16]) -> String {
    let h: Vec<String> = b.iter().map(|x| format!("{x:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        h[0..4].concat(),
        h[4..6].concat(),
        h[6..8].concat(),
        h[8..10].concat(),
        h[10..16].concat()
    )
}
