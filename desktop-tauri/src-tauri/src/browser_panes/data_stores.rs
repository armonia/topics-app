//! Which store a pane lives on, and how it is emptied: identity of the store,
//! profile, full purge and cache-only purge.

use super::*;

/// Deterministic 16-byte data-store identifier for a pane's contextId — feeds
/// `WKWebsiteDataStore dataStoreForIdentifier:` (via tauri's
/// `data_store_identifier`, plumbed to wry) so each isolated pane gets its OWN
/// cookie/localStorage silo that PERSISTS across app restarts (the contextId is
/// stable in the pane store, e.g. `browser:<uuid>` or the project path).
///
/// Two seeded FNV-1a 64-bit hashes → 16 bytes, then RFC 4122 version/variant
/// bits are forced (also guarantees the UUID is never all-zero, which
/// dataStoreForIdentifier rejects). ⚠️ This derivation is CONTRACT: changing
/// seeds/algorithm orphans every existing pane's cookie store on disk.
pub(crate) fn data_store_uuid_for(context_id: &str) -> [u8; 16] {
    fn fnv1a64(seed: u64, bytes: &[u8]) -> u64 {
        let mut h = seed;
        for &b in bytes {
            h ^= b as u64;
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
        h
    }
    // Seed A = FNV-1a offset basis; seed B = golden-ratio constant (distinct
    // streams over the same input → 128 independent-ish bits).
    let a = fnv1a64(0xcbf2_9ce4_8422_2325, context_id.as_bytes());
    let b = fnv1a64(0x9e37_79b9_7f4a_7c15, context_id.as_bytes());
    let mut out = [0u8; 16];
    out[..8].copy_from_slice(&a.to_be_bytes());
    out[8..].copy_from_slice(&b.to_be_bytes());
    out[6] = (out[6] & 0x0F) | 0x40; // version nibble (v4 layout) — never zero
    out[8] = (out[8] & 0x3F) | 0x80; // RFC 4122 variant
    out
}

/// The name a contextId's store has ON DISK, the same on all three platforms.
///
/// On macOS it is the name WebKit itself gives the folder of a store by
/// identifier; on Windows and Linux it is the name we give it (see
/// [`pane_store_dir`]). Having a single one is what lets the reaper recognise its
/// folders everywhere with the same code.
pub(crate) fn pane_store_dir_name(context_id: &str) -> String {
    uuid_str_from_bytes(&data_store_uuid_for(context_id))
}

/// Where the stores live, one folder each, on every platform.
fn stores_root(_app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    #[cfg(target_os = "macos")]
    return website_data_store_dir();
    #[cfg(not(target_os = "macos"))]
    return pane_store_root(_app);
}

/// The profile a pane is on. Its own store is one that already has a folder: it is
/// never made by asking, or a pane would leave the shared profile by accident.
pub(crate) fn pane_profile(app: &tauri::AppHandle, id: &str) -> Profile {
    let own = stores_root(app).is_some_and(|root| root.join(pane_store_dir_name(id)).is_dir());
    Profile::of(id, own)
}

/// Whether an agent may send this pane to `url`. A tab of the person holds their
/// sign-ins for every site, so an agent stays on the site already open there, as
/// when a tab knew that one only; for any other it has pages of its own.
// ENGINES: wkwebview, webview2, webkitgtk - portable: the profile is read from the id and from the folders.
#[tauri::command]
pub(crate) fn browser_agent_may_open(app: tauri::AppHandle, id: String, url: String) -> bool {
    let open = last_pane_url(&browser_label(&id)).and_then(|u| site_of_url(&u));
    pane_profile(&app, &id) != Profile::Person || (open.is_some() && open == site_of_url(&url))
}

/// "Keep this tab separate": from its next opening the pane has a store of its
/// own, empty. The caller closes and reopens it. False when it had one already.
// ENGINES: wkwebview, webview2, webkitgtk - portable: the stores are folders on the three engines.
#[tauri::command]
pub(crate) fn browser_keep_separate(app: tauri::AppHandle, id: String) -> Result<bool, String> {
    if pane_profile(&app, &id) == Profile::Own {
        return Ok(false);
    }
    let root = stores_root(&app).ok_or("no folder for the browser stores")?;
    std::fs::create_dir_all(root.join(pane_store_dir_name(&id))).map_err(|e| e.to_string())?;
    Ok(true)
}

/// The `browser-stores/` folder under the app's local data: the root of all the
/// stores of isolated panes off macOS.
///
/// The root is asked of the app and not of a guessed `env::var`, because it is
/// the app that knows whether it runs packaged or from `cargo run`: by guessing,
/// the reaper would sweep the other one's folder.
#[cfg(not(target_os = "macos"))]
pub(crate) fn pane_store_root(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    use tauri::Manager;
    Some(app.path().app_local_data_dir().ok()?.join("browser-stores"))
}

/// The store folder of ONE isolated pane, off macOS. The only place where that
/// path is computed: creation, purge and reaper all go through here, because one
/// day two derivations diverge and the purge deletes another pane's folder.
///
/// Windows and Linux have nothing resembling `dataStoreForIdentifier:`: wry
/// implements `data_store_identifier` only on WKWebView. The only lever the two
/// engines share is the FOLDER, that is `WebviewBuilder::data_directory`:
/// tauri-runtime-wry uses it as the key of the `WebContext` store, and from there
/// come the WebView2 user-data folder on Windows and the `WebsiteDataManager`
/// (data, cache and cookie jar) on WebKitGTK.
///
/// THE PRICE, to be said and not hidden: one user-data folder per pane means one
/// WebView2 environment per pane, that is one browser process each; and on
/// WebKitGTK one `WebContext` per pane, that is one set of processes each. It is
/// not our choice, it is how the two engines separate profiles. The per-topic
/// isolation that costs nothing on macOS (a single network process, many data
/// stores) is paid here in processes.
#[cfg(not(target_os = "macos"))]
pub(crate) fn pane_store_dir(app: &tauri::AppHandle, context_id: &str) -> Option<std::path::PathBuf> {
    Some(pane_store_root(app)?.join(pane_store_dir_name(context_id)))
}

/// Purge a browser pane's PERSISTENT on-disk `WKWebsiteDataStore` — the cookie/
/// localStorage/IndexedDB silo keyed by `data_store_uuid_for(id)`. `browser_close`
/// frees the CONTENT (about:blank) but the persistent store lives on disk forever;
/// an audit on 2026-08-02 found ~1.1 GB accumulated across contexts that no pane
/// will ever reopen. This reclaims it.
///
/// ⚠️ DESTRUCTIVE + IRREVERSIBLE: this deletes the login/session for `id`.
///
/// It is NO longer the command of closing. It was, and it was the wrong trade:
/// the measurement of 2026-08-12 on the 45 real stores (2.32 GB) says cookies are
/// **44 KB IN ALL**, one kilobyte per store, while 70% of the space is
/// NetworkCache. Deleting the session "to make room" threw away one kilobyte to
/// free fifty thousand, and whoever reopened the tab paid the bill by finding
/// themselves logged out. Closing now calls `browser_purge_cache`, which takes
/// the same bytes and leaves the identity.
///
/// Two legitimate callers remain, and both have a permit closing did not: the
/// expiry reaper (`browser_reap_data_stores`, a store that NO pane claims any
/// more) and, when it exists, the explicit "Forget this site" command, where the
/// one asking to forget is the user.
///
/// macOS 14+ (`removeDataStoreForIdentifier:completionHandler:`); older systems
/// no-op via `respondsToSelector:`. Caveat: wry never deallocates the WKWebView
/// (`browser_close`'s retain-leak note), so if the just-closed view still pins the
/// store WebKit may answer the completion handler with an error — we log and move
/// on (no regression; the on-disk bytes are reclaimed on the next relaunch's close
/// when nothing pins them). Fire-and-forget: we don't block the caller on the
/// async completion.
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: WKWebsiteDataStore, then browser_win and browser_linux.
#[tauri::command]
pub(crate) fn browser_purge_data_store(app: tauri::AppHandle, id: String) -> Result<(), String> {
    no_abort("browser_purge_data_store", move || {
        if pane_profile(&app, &id) != Profile::Own {
            return browser_close_inner(app, id);
        }
        #[cfg(target_os = "macos")]
        {
            // Close first (idempotent) so the store has the best chance of being free.
            let _ = browser_close_inner(app.clone(), id.clone());
            use crate::mac::*;
            let bytes = data_store_uuid_for(&id);
            let id_for_log = id.clone();
            // WebKit class methods want the main thread + an autorelease pool;
            // hop onto it. Fire-and-forget — we don't join the async completion.
            let _ = app.run_on_main_thread(move || unsafe {
                let cls = class!(WKWebsiteDataStore);
                let sel = sel!(removeDataStoreForIdentifier:completionHandler:);
                let responds: BOOL = msg_send![cls, respondsToSelector: sel];
                if responds != YES {
                    return; // pre-macOS-14: no per-identifier removal API.
                }
                // NSUUID initWithUUIDBytes: wants a `const uuid_t` = `const u8[16]`.
                let uuid_alloc: id = msg_send![class!(NSUUID), alloc];
                let uuid: id = msg_send![uuid_alloc, initWithUUIDBytes: bytes.as_ptr()];
                if uuid == nil {
                    return;
                }
                let handler = block2::RcBlock::new(move |err: id| {
                    if err != nil {
                        let desc: id = msg_send![err, localizedDescription];
                        eprintln!(
                            "[browser_purge_data_store] {}: {}",
                            id_for_log,
                            nsobject_to_string(desc)
                        );
                    }
                });
                let _: () = msg_send![cls, removeDataStoreForIdentifier: uuid, completionHandler: &*handler];
            });
        }
        #[cfg(not(target_os = "macos"))]
        {
            let label = browser_label(&id);
            let dir = pane_store_dir(&app, &id);
            // The engine is not touched from the main thread, and this command is
            // synchronous: the work goes to a worker. Fire-and-forget like the macOS branch,
            // which does not wait for WebKit's completion either.
            tauri::async_runtime::spawn_blocking(move || {
                use tauri::Manager;
                // THE ORDER MATTERS, AND IT IS THE OPPOSITE OF MACOS. First delete from the
                // engine WHILE the view is alive, then close, and the folder is only the last
                // pass. Trusting `remove_dir_all` alone would delete NOTHING on Windows: the
                // user-data folder stays open by the WebView2 environment as long as that lives,
                // and on files in use the removal simply fails. On macOS the problem does not
                // arise, because there WebKit deletes and not the filesystem.
                if let Some(wv) = app.get_webview(&label) {
                    #[cfg(target_os = "windows")]
                    let done = crate::browser_win::purge_all_blocking(&wv);
                    #[cfg(not(target_os = "windows"))]
                    let done = crate::browser_linux::purge_all_blocking(&wv);
                    if let Err(e) = done {
                        eprintln!("[browser_purge_data_store] {id}: {e}");
                    }
                }
                let _ = browser_close_inner(app.clone(), id.clone());
                // What is left are the files the environment held open: they go at the next
                // launch, by the hand of the reaper, which will find that store orphan and idle.
                if let Some(dir) = dir {
                    match std::fs::remove_dir_all(&dir) {
                        Ok(()) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                        Err(e) => eprintln!(
                            "[browser_purge_data_store] {id}: {} non rimossa: {e}",
                            dir.display()
                        ),
                    }
                }
            });
        }
        Ok(())
    })
}

/// Empties the CACHE of a pane's store and leaves the identity alone.
///
/// It is the command of closing, and it replaces `browser_purge_data_store` in
/// that role. Measured on 2026-08-12 on 45 real stores (2.32 GB on disk):
///
///   NetworkCache   1.65 GB   70%   ← can be regenerated, goes
///   Origins          685 MB   29%   ← localStorage/IndexedDB, STAYS
///   Cookies           44 KB    0%   ← the login, STAYS
///
/// 70% comes back at every close without touching the kilobyte that keeps you
/// signed in to the site: the trade "either the login or the space" did not
/// exist, they were two different drawers of the same cabinet.
///
/// The types removed are the caches only: disk, fetch, memory and the service
/// worker registrations (a registration without its CacheStorage is dead weight,
/// and it is rewritten at the first visit). It does NOT touch `Cookies`,
/// `LocalStorage`, `SessionStorage`, `IndexedDB`: they are the identity on the
/// site.
///
/// macOS 14+ (`dataStoreForIdentifier:`, the SAME gate as
/// `removeDataStoreForIdentifier:` that the full purge already uses); older =
/// no-op via `respondsToSelector:`. Fire-and-forget like its sibling: we do not
/// wait for the asynchronous completion.
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: WKWebsiteDataStore, then browser_win and browser_linux.
#[tauri::command]
pub(crate) fn browser_purge_cache(app: tauri::AppHandle, id: String) -> Result<(), String> {
    no_abort("browser_purge_cache", move || {
        // On a shared profile the cache is every other tab's too. And asking WebKit
        // for this pane's own store would create it.
        if pane_profile(&app, &id) != Profile::Own {
            return Ok(());
        }
        #[cfg(target_os = "macos")]
        {
            let bytes = data_store_uuid_for(&id);
            let id_for_log = id.clone();
            let _ = app.run_on_main_thread(move || unsafe {
                empty_store_cache(bytes, id_for_log);
            });
        }
        #[cfg(not(target_os = "macos"))]
        {
            // OFF MACOS THE STORE HAS NO NAME: THE VIEW HAS IT. And that decides both which
            // way the command goes and WHEN it can be called.
            //
            // On macOS the store is reopened by identifier, so the cache can be emptied even
            // with the pane already dead, and that is why the client called this command
            // AFTER `browser_close`. Here the only road to the WebView2 profile and to the
            // `WebsiteDataManager` goes through the webview: with the view closed
            // `get_webview` finds nothing any more and this command would be a silent no-op,
            // that is exactly the fault the card came to fix. For this reason
            // `usePaneLifecycle` now empties BEFORE closing.
            //
            // And for the same reason it does not go through a worker: the command is
            // synchronous, that is it already runs on the UI thread, where `with_webview`
            // executes at once and inline (tauri-runtime-wry, `send_user_message`). So the
            // order between this command and the `browser_close` that follows stays the one
            // the client sent them in. A `spawn_blocking` would lose it: the worker would
            // wake with the view already closed. The end of the deletion is not awaited, as
            // on macOS.
            use tauri::Manager;
            let Some(wv) = app.get_webview(&browser_label(&id)) else {
                return Ok(());
            };
            #[cfg(target_os = "windows")]
            let done = crate::browser_win::purge_cache_detached(&wv);
            #[cfg(not(target_os = "windows"))]
            let done = crate::browser_linux::purge_cache_detached(&wv);
            if let Err(e) = done {
                eprintln!("[browser_purge_cache] {id}: {e}");
            }
        }
        Ok(())
    })
}

/// The stable keys (the ones the client sees in `browser_site_data_records`) of
/// the data types that are CACHE: what `browser_purge_cache` and
/// `browser_reap_store_caches` remove, and the only things they remove.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(crate) const CACHE_DATA_TYPE_KEYS: [&str; 4] = ["diskCache", "fetchCache", "memoryCache", "serviceWorkers"];

/// The keys of the data types that are IDENTITY: cookies and the storage a
/// login lives in. No cache cleanup may ever name one of them.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) const IDENTITY_DATA_TYPE_KEYS: [&str; 5] = ["cookies", "localStorage", "sessionStorage", "indexedDB", "webSql"];

/// Every key `known_data_types` maps to a WebKit constant: the identity ones,
/// the cache ones and `offlineAppCache`, which no cleanup removes.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) const KNOWN_DATA_TYPE_KEYS: [&str; 10] = [
    "cookies",
    "localStorage",
    "sessionStorage",
    "indexedDB",
    "webSql",
    "diskCache",
    "memoryCache",
    "fetchCache",
    "offlineAppCache",
    "serviceWorkers",
];

/// Each WebKit data type constant with its stable key.
///
/// The constants are external symbols of the WebKit framework (already linked
/// by wry), not strings written here: a wrong literal would remove NOTHING and
/// nobody would notice, while a symbol either links or does not compile.
#[cfg(target_os = "macos")]
pub(crate) unsafe fn known_data_types() -> [(crate::mac::id, &'static str); 10] {
    use crate::mac::*;
    extern "C" {
        static WKWebsiteDataTypeCookies: id;
        static WKWebsiteDataTypeLocalStorage: id;
        static WKWebsiteDataTypeSessionStorage: id;
        static WKWebsiteDataTypeIndexedDBDatabases: id;
        static WKWebsiteDataTypeWebSQLDatabases: id;
        static WKWebsiteDataTypeDiskCache: id;
        static WKWebsiteDataTypeMemoryCache: id;
        static WKWebsiteDataTypeFetchCache: id;
        static WKWebsiteDataTypeOfflineWebApplicationCache: id;
        static WKWebsiteDataTypeServiceWorkerRegistrations: id;
    }
    [
        (WKWebsiteDataTypeCookies, "cookies"),
        (WKWebsiteDataTypeLocalStorage, "localStorage"),
        (WKWebsiteDataTypeSessionStorage, "sessionStorage"),
        (WKWebsiteDataTypeIndexedDBDatabases, "indexedDB"),
        (WKWebsiteDataTypeWebSQLDatabases, "webSql"),
        (WKWebsiteDataTypeDiskCache, "diskCache"),
        (WKWebsiteDataTypeMemoryCache, "memoryCache"),
        (WKWebsiteDataTypeFetchCache, "fetchCache"),
        (WKWebsiteDataTypeOfflineWebApplicationCache, "offlineAppCache"),
        (WKWebsiteDataTypeServiceWorkerRegistrations, "serviceWorkers"),
    ]
}

/// The `NSSet` of the WebKit cache types alone, built from `CACHE_DATA_TYPE_KEYS`
/// so that the list a unit test checks is the list that is removed.
#[cfg(target_os = "macos")]
pub(crate) unsafe fn cache_only_data_types() -> crate::mac::id {
    use crate::mac::*;
    let known = known_data_types();
    let items: Vec<id> = CACHE_DATA_TYPE_KEYS
        .iter()
        .filter_map(|key| known.iter().find(|(_, k)| k == key).map(|(c, _)| *c))
        .collect();
    msg_send![class!(NSSet), setWithObjects: items.as_ptr(), count: items.len()]
}

/// Empties the cache of the store named by `bytes` (its UUID), keeping cookies,
/// local storage, session storage and IndexedDB. Runs on the main thread; the
/// completion is not awaited. Shared by the close of a pane and by the cache
/// reaper of idle orphan stores, so both remove exactly the same types.
#[cfg(target_os = "macos")]
pub(crate) unsafe fn empty_store_cache(bytes: [u8; 16], label: String) {
    use crate::mac::*;
    let cls = class!(WKWebsiteDataStore);
    let sel = sel!(dataStoreForIdentifier:);
    let responds: BOOL = msg_send![cls, respondsToSelector: sel];
    if responds != YES {
        return; // pre-macOS-14: no store by identifier.
    }
    let uuid_alloc: id = msg_send![class!(NSUUID), alloc];
    let uuid: id = msg_send![uuid_alloc, initWithUUIDBytes: bytes.as_ptr()];
    if uuid == nil {
        return;
    }
    let store: id = msg_send![cls, dataStoreForIdentifier: uuid];
    if store == nil {
        return;
    }
    let types = cache_only_data_types();
    if types == nil {
        return;
    }
    // `distantPast` = the whole cache, not only the recent one.
    let since: id = msg_send![class!(NSDate), distantPast];
    let handler = block2::RcBlock::new(move || {
        let _ = &label; // the block owns the label for the log only
    });
    let _: () = msg_send![store, removeDataOfTypes: types, modifiedSince: since, completionHandler: &*handler];
}
