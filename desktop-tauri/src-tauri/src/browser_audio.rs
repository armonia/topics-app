//! THE SOUND OF A BROWSER PANE.
//!
//! A page an agent opens is born muted, and only the person's speaker button
//! turns its sound on (MEDIA-07). The mute is the ENGINE's, over the whole page:
//! pausing elements from a script misses Web Audio and frames of other origins,
//! which is what games and 3D sites play with.
//!
//! WebKit keeps the state on the view, not on the document: it is handed again
//! to every new web process, so it holds across navigations and reloads
//! (`WebPageProxy::creationParameters`, `parameters.muted`). A muted page still
//! reports that it is playing (`DefaultAudioDestinationNode::render`: "the muted
//! state does not affect the audio destination node's effective playing state"),
//! which is how the tab knows there is a sound to hear.

use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
struct Sound {
    muted: bool,
    playing: bool,
    /// The page played while muted, since its last navigation.
    tried: bool,
    /// Which document the view committed last; 0 before the first.
    page: u64,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
pub(crate) struct SoundMsg {
    pub(crate) id: String,
    pub(crate) muted: bool,
    pub(crate) playing: bool,
    pub(crate) tried: bool,
    pub(crate) page: u64,
}

static SOUNDS: LazyLock<Mutex<HashMap<String, Sound>>> = LazyLock::new(Default::default);

/// True when the pane is new here, or something about its sound is.
fn write(id: &str, change: impl FnOnce(&mut Sound)) -> bool {
    let Ok(mut sounds) = SOUNDS.lock() else { return false };
    let before = sounds.get(id).copied();
    let sound = sounds.entry(id.to_string()).or_default();
    change(sound);
    sound.tried = sound.muted && (sound.tried || sound.playing);
    before != Some(*sound)
}

fn update(id: &str, change: impl FnOnce(&mut Sound)) {
    if write(id, change) {
        tell_windows();
    }
}

/// Not in the tests: calling the windows links the whole webview runtime into
/// their program, which on Windows then does not start (0xc0000139, it carries
/// no manifest for the common controls the runtime imports).
#[cfg(test)]
fn tell_windows() {}

/// The whole list goes to every window of the app at each change, so that none
/// has to ask in between. Reads `SOUNDS`: the caller has let go of it.
#[cfg(not(test))]
fn tell_windows() {
    use tauri::Manager;
    let Some(app) = crate::window_chrome::SHELL_APP.get() else { return };
    let Ok(detail) = serde_json::to_string(&states()) else { return };
    let js = format!("window.dispatchEvent(new CustomEvent('topics:page-audio',{{detail:{detail}}}))");
    for (label, page) in app.webviews() {
        // Never to a site: a pane is a webview too, and so is a popup it opened.
        if crate::windows_acrylic::is_app_shell(&label) {
            let _ = page.eval(&js);
        }
    }
}

pub(crate) fn is_muted(id: &str) -> bool {
    SOUNDS.lock().ok().and_then(|s| s.get(id).map(|s| s.muted)).unwrap_or(false)
}

pub(crate) fn note_muted(id: &str, muted: bool) {
    update(id, |s| s.muted = muted);
}

pub(crate) fn note_playing(id: &str, playing: bool) {
    update(id, |s| s.playing = playing);
}

/// One count for every view: a view made again never repeats a number.
static PAGES: AtomicU64 = AtomicU64::new(0);

/// Another document: what the one before tried to play is not its business, and
/// a window waiting for it (the person typed `/browser`) learns it is there.
pub(crate) fn note_new_page(id: &str) {
    update(id, |s| {
        s.tried = false;
        s.page = PAGES.fetch_add(1, Ordering::Relaxed) + 1;
    });
}

pub(crate) fn forget(id: &str) {
    let gone = SOUNDS.lock().ok().and_then(|mut sounds| sounds.remove(id));
    if gone.is_some() {
        tell_windows();
    }
}

pub(crate) fn states() -> Vec<SoundMsg> {
    let Ok(sounds) = SOUNDS.lock() else { return Vec::new() };
    sounds
        .iter()
        .map(|(id, s)| SoundMsg { id: id.clone(), muted: s.muted, playing: s.playing, tried: s.tried, page: s.page })
        .collect()
}

/// Mute or unmute a live view. Runs at once when called on the main thread, so a
/// view just created is muted before its first page can play.
pub(crate) fn apply(wv: &tauri::Webview, muted: bool) {
    let _ = wv.with_webview(move |platform| {
        #[cfg(target_os = "macos")]
        unsafe {
            mac::set_muted(platform.inner() as crate::mac::id, muted);
        }
        #[cfg(target_os = "windows")]
        win::set_muted(&platform, muted);
        #[cfg(target_os = "linux")]
        {
            use webkit2gtk::WebViewExt;
            platform.inner().set_is_muted(muted);
        }
    });
}

/// Follow what the view plays, for as long as it lives.
pub(crate) fn watch(wv: &tauri::Webview, id: &str) {
    let id = id.to_string();
    let _ = wv.with_webview(move |platform| {
        #[cfg(target_os = "macos")]
        unsafe {
            mac::watch(platform.inner() as crate::mac::id, id);
        }
        #[cfg(target_os = "windows")]
        win::watch(&platform, move |playing| note_playing(&id, playing));
        #[cfg(target_os = "linux")]
        {
            use webkit2gtk::WebViewExt;
            platform.inner().connect_is_playing_audio_notify(move |view| note_playing(&id, view.is_playing_audio()));
        }
    });
}

/// The speaker button: the sound of a pane and of the popups it opened. Asked
/// before the pane exists, it is the state the pane is born with.
// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms in `apply`: the page mute of each engine.
#[tauri::command]
pub(crate) fn browser_set_muted(app: tauri::AppHandle, id: String, muted: bool) -> Result<(), String> {
    crate::browser_panes::no_abort("browser_set_muted", move || {
        use crate::browser_panes;
        use tauri::Manager;
        note_muted(&id, muted);
        let popups = browser_panes::pane_popups().iter().filter(|(_, pane)| *pane == id).map(|(label, _)| label.clone()).collect::<Vec<_>>();
        for label in std::iter::once(browser_panes::browser_label(&id)).chain(popups) {
            if let Some(wv) = app.get_webview(&label) {
                apply(&wv, muted);
            }
        }
        Ok(())
    })
}

/// Who is muted, who plays, who tried to: every pane of the app, whatever window
/// it is in. Asked once by a page that loads; the changes reach it by themselves.
// ENGINES: wkwebview, webview2, webkitgtk - one body: each engine reports its changes through `watch`.
#[tauri::command]
pub(crate) fn browser_audio_states() -> Vec<SoundMsg> {
    states()
}

#[cfg(target_os = "macos")]
pub(crate) use mac::unwatch;

#[cfg(target_os = "macos")]
mod mac {
    use crate::mac::*;
    use std::collections::HashMap;
    use std::sync::{LazyLock, Mutex, OnceLock};

    /// `_WKMediaAudioMuted` (WKWebViewPrivate.h). The other bits mute the camera
    /// and the microphone, and stay as they are.
    const AUDIO_MUTED: usize = 1;
    const KEY: &str = "_isPlayingAudio";

    /// Observed view -> its pane.
    static WATCHED: LazyLock<Mutex<HashMap<usize, String>>> = LazyLock::new(Default::default);

    // Private WKWebView calls: asked first, absent means the page keeps its sound.
    pub(super) unsafe fn set_muted(view: id, muted: bool) {
        let known: bool = msg_send![view, respondsToSelector: sel!(_setPageMuted:)];
        if !known {
            return;
        }
        let readable: bool = msg_send![view, respondsToSelector: sel!(_mediaMutedState)];
        let now: usize = if readable { msg_send![view, _mediaMutedState] } else { 0 };
        let next = if muted { now | AUDIO_MUTED } else { now & !AUDIO_MUTED };
        let _: () = msg_send![view, _setPageMuted: next];
    }

    unsafe fn is_playing(view: id) -> bool {
        let known: bool = msg_send![view, respondsToSelector: sel!(_isPlayingAudio)];
        known && { let on: bool = msg_send![view, _isPlayingAudio]; on }
    }

    extern "C" fn observe(
        _this: &objc2::runtime::AnyObject,
        _sel: objc2::runtime::Sel,
        _key: *mut objc2::runtime::AnyObject,
        view: *mut objc2::runtime::AnyObject,
        _change: *mut objc2::runtime::AnyObject,
        _context: *mut std::ffi::c_void,
    ) {
        let pane = WATCHED.lock().ok().and_then(|w| w.get(&(view as usize)).cloned());
        if let Some(pane) = pane {
            super::note_playing(&pane, unsafe { is_playing(view) });
        }
    }

    fn observer() -> id {
        static OBSERVER: OnceLock<usize> = OnceLock::new();
        *OBSERVER.get_or_init(|| unsafe {
            let mut decl = objc2::runtime::ClassBuilder::new(c"TopicsPaneSoundObserver", class!(NSObject))
                .expect("register TopicsPaneSoundObserver");
            decl.add_method(
                sel!(observeValueForKeyPath:ofObject:change:context:),
                observe as extern "C" fn(_, _, _, _, _, _),
            );
            let instance: id = msg_send![decl.register(), new];
            instance as usize
        }) as id
    }

    pub(super) unsafe fn watch(view: id, pane: String) {
        let known: bool = msg_send![view, respondsToSelector: sel!(_isPlayingAudio)];
        let Ok(mut watched) = WATCHED.lock() else { return };
        // Observing twice would need two removals.
        if !known || watched.insert(view as usize, pane).is_some() {
            return;
        }
        drop(watched);
        let key = objc2_foundation::NSString::from_str(KEY);
        let _: () = msg_send![view, addObserver: observer(), forKeyPath: &*key, options: 0usize, context: std::ptr::null_mut::<std::ffi::c_void>()];
    }

    /// Before the view closes: a view that dies observed raises.
    pub(crate) fn unwatch(pane: &str) {
        let views: Vec<usize> = match WATCHED.lock() {
            Ok(mut w) => {
                let mine = w.iter().filter(|(_, p)| *p == pane).map(|(v, _)| *v).collect::<Vec<_>>();
                w.retain(|_, p| p != pane);
                mine
            }
            Err(_) => return,
        };
        let key = objc2_foundation::NSString::from_str(KEY);
        for view in views {
            let _: () = unsafe { msg_send![view as id, removeObserver: observer(), forKeyPath: &*key] };
        }
    }
}

#[cfg(target_os = "windows")]
mod win {
    use webview2_com::IsDocumentPlayingAudioChangedEventHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_8;
    use windows::core::{Interface, BOOL};

    /// Absent on a runtime from before the page mute: the page keeps its sound.
    fn view(platform: &tauri::webview::PlatformWebview) -> Option<ICoreWebView2_8> {
        unsafe { platform.controller().CoreWebView2() }.ok()?.cast().ok()
    }

    /// The page mute, all frames and Web Audio included.
    pub(super) fn set_muted(platform: &tauri::webview::PlatformWebview, muted: bool) {
        if let Some(view) = view(platform) {
            let _ = unsafe { view.SetIsMuted(muted) };
        }
    }

    /// `IsDocumentPlayingAudio` is true for a muted page that plays, like on macOS.
    pub(super) fn watch(platform: &tauri::webview::PlatformWebview, on_change: impl Fn(bool) + 'static) {
        let Some(view) = view(platform) else { return };
        let handler = IsDocumentPlayingAudioChangedEventHandler::create(Box::new(move |sender, _| {
            let mut playing = BOOL(0);
            if let Some(view) = sender.and_then(|s| s.cast::<ICoreWebView2_8>().ok()) {
                unsafe { view.IsDocumentPlayingAudio(&mut playing) }?;
            }
            on_change(playing.as_bool());
            Ok(())
        }));
        let mut token = Default::default();
        let _ = unsafe { view.add_IsDocumentPlayingAudioChanged(&handler, &mut token) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn of(id: &str) -> Option<(bool, bool, bool)> {
        states().into_iter().find(|s| s.id == id).map(|s| (s.muted, s.playing, s.tried))
    }

    #[test]
    fn a_muted_page_that_plays_is_remembered_until_the_next_page() {
        note_muted("a", true);
        assert_eq!(of("a"), Some((true, false, false)));
        note_playing("a", true);
        note_playing("a", false);
        assert_eq!(of("a"), Some((true, false, true)));
        note_new_page("a");
        assert_eq!(of("a"), Some((true, false, false)));
        assert!(is_muted("a"));
    }

    #[test]
    fn each_new_page_counts_higher_than_any_before() {
        let page = |id: &str| states().into_iter().find(|s| s.id == id).map(|s| s.page);
        note_muted("e", true);
        assert_eq!(page("e"), Some(0));
        note_new_page("e");
        let first = page("e").unwrap_or(0);
        assert!(first > 0);
        forget("e");
        note_new_page("e");
        assert!(page("e").unwrap_or(0) > first, "a view made again does not start over");
    }

    #[test]
    fn turning_the_sound_on_clears_the_attempt() {
        note_muted("b", true);
        note_playing("b", true);
        note_muted("b", false);
        assert_eq!(of("b"), Some((false, true, false)));
        note_muted("b", true);
        assert_eq!(of("b"), Some((true, true, true)));
    }

    #[test]
    fn the_same_news_is_told_once() {
        assert!(write("d", |s| s.muted = false), "a new pane is news, even a silent one");
        assert!(!write("d", |s| s.playing = false));
        assert!(write("d", |s| s.playing = true));
        assert!(!write("d", |s| s.playing = true));
        assert!(write("d", |s| s.muted = true));
    }

    #[test]
    fn a_closed_pane_leaves_nothing() {
        note_muted("c", true);
        forget("c");
        assert_eq!(of("c"), None);
        assert!(!is_muted("c"));
    }
}
