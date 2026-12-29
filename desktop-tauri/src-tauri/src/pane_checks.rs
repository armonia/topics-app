//! The pane commands as the app runs them, for `examples/pane_profile.rs`: an
//! example is another crate and sees only what is public. Nothing else uses it.
use crate::browser_panes as panes;
use tauri::AppHandle;

pub fn open(app: &AppHandle, id: &str, url: &str) -> Result<(), String> {
    panes::browser_open(app.clone(), id.into(), url.into(), 0.0, 0.0, 400.0, 300.0, Some(true), Some("main".into()), None).map(|_| ())
}

/// As `open`, for a page an agent asked for.
pub fn open_muted(app: &AppHandle, id: &str, url: &str) -> Result<(), String> {
    panes::browser_open(app.clone(), id.into(), url.into(), 0.0, 0.0, 400.0, 300.0, Some(true), Some("main".into()), Some(true)).map(|_| ())
}

pub fn set_muted(app: &AppHandle, id: &str, muted: bool) -> Result<(), String> {
    crate::browser_audio::browser_set_muted(app.clone(), id.into(), muted)
}

/// (muted, playing, tried) of a pane, as the client reads it.
pub fn sound(id: &str) -> Option<(bool, bool, bool)> {
    crate::browser_audio::browser_audio_states().into_iter().find(|s| s.id == id).map(|s| (s.muted, s.playing, s.tried))
}

pub fn eval(app: &AppHandle, id: &str, js: &str) -> String {
    tauri::async_runtime::block_on(panes::browser_eval_js(app.clone(), id.into(), js.into(), None)).unwrap_or_else(|e| e)
}

pub fn set_visible(app: &AppHandle, id: &str, visible: bool) -> Result<(), String> {
    panes::browser_set_visible(app.clone(), id.into(), visible)
}

pub fn reload(app: &AppHandle, id: &str) -> Result<(), String> {
    panes::browser_reload(app.clone(), id.into())
}

pub fn navigate(app: &AppHandle, id: &str, url: &str) -> Result<(), String> {
    panes::browser_navigate(app.clone(), id.into(), url.into())
}

/// The address of the page a pane has finished loading; empty while it is on its way.
pub fn shown(app: &AppHandle, id: &str) -> String {
    let js = "document.readyState==='complete'?location.href:''";
    tauri::async_runtime::block_on(panes::browser_eval_js(app.clone(), id.into(), js.into(), None)).unwrap_or_default()
}

/// What a tab does when it closes: empties its cache, then goes.
pub fn close(app: &AppHandle, id: &str) -> Result<(), String> {
    panes::browser_purge_cache(app.clone(), id.into())?;
    panes::browser_close(app.clone(), id.into(), None)
}

pub fn cookies(app: &AppHandle, id: &str) -> Result<String, String> {
    tauri::async_runtime::block_on(panes::browser_pane_get_cookies(app.clone(), id.into()))
}

/// A saved state laid by itself, as the shared session does.
pub fn lay_saved(app: &AppHandle, id: &str, cookies: &str) -> Result<String, String> {
    let cookies = serde_json::from_str(cookies).map_err(|e| e.to_string())?;
    tauri::async_runtime::block_on(panes::browser_pane_set_cookies(app.clone(), id.into(), cookies, Some(true)))
}

pub fn keep_separate(app: &AppHandle, id: &str) -> Result<bool, String> {
    panes::browser_keep_separate(app.clone(), id.into())
}

pub fn agent_may_open(app: &AppHandle, id: &str, url: &str) -> bool {
    panes::browser_agent_may_open(app.clone(), id.into(), url.into())
}

pub fn import_sign_ins(app: &AppHandle) {
    panes::import_sign_ins(app);
}

/// The folder of the stores, and the name of the one `id` has or would have.
pub fn store(id: &str) -> Option<(std::path::PathBuf, String)> {
    Some((panes::website_data_store_dir()?, panes::pane_store_dir_name(id)))
}
