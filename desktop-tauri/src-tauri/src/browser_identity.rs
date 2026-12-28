//! What a browser pane is on macOS before its first request: which browser it
//! says it is, which data store it uses, and what shows until its page arrives.
//!
//! SIGNATURE. A bare WKWebView signs `... AppleWebKit/605.1.15 (KHTML, like Gecko)`
//! and stops there, and sites that look for `Version/x Safari/y` answer with the
//! page they keep for unknown browsers: google.com sent 93 KB without a
//! `<textarea>` instead of 298 KB (2026-12-27). The missing tail goes on the
//! CONFIGURATION, not in `customUserAgent`: a popup is built on a copy of its
//! opener's configuration and inherits it, and clearing the custom agent after a
//! device emulation falls back to it.
//!
//! GROUND. A WKWebView paints white from the moment it exists, so a pane was a
//! white rectangle until its page came. It is born see-through, with the client's
//! waiting screen under it, and gets its white ground back when a page commits:
//! WebKit holds the drawing until that page has something to show, and a page
//! with no background of its own still reads on white.

use crate::mac::*;
use objc2::rc::Retained;
use objc2::MainThreadMarker;
use objc2_foundation::{NSString, NSUUID};
use objc2_web_kit::{WKWebViewConfiguration, WKWebsiteDataStore};

/// Frozen by Apple: every Safari since 11 signs this build, whatever its version.
const SAFARI_BUILD: &str = "605.1.15";

fn is_version(v: &str) -> bool {
    !v.is_empty() && v.split('.').all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

/// Safari's version when it cannot be read: the system's own. They are the same
/// number since macOS 26; before that Safari was three ahead (macOS 15, Safari 18).
fn safari_version_for_os(major: isize, minor: isize) -> String {
    if major >= 26 {
        format!("{major}.{minor}")
    } else {
        format!("{}.{minor}", major + 3)
    }
}

fn signature(version: &str) -> String {
    format!("Version/{version} Safari/{SAFARI_BUILD}")
}

/// The version of the Safari on this Mac, read once.
fn safari_version() -> &'static str {
    static VERSION: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    VERSION.get_or_init(|| {
        let read = unsafe {
            let path = NSString::from_str("/Applications/Safari.app");
            let key = NSString::from_str("CFBundleShortVersionString");
            let bundle: id = msg_send![class!(NSBundle), bundleWithPath: &*path];
            if bundle == nil {
                String::new()
            } else {
                let value: id = msg_send![bundle, objectForInfoDictionaryKey: &*key];
                crate::browser_panes::ns_string_to_rust(value)
            }
        };
        if is_version(&read) {
            return read;
        }
        let os = objc2_foundation::NSProcessInfo::processInfo().operatingSystemVersion();
        safari_version_for_os(os.majorVersion, os.minorVersion)
    })
}

/// The configuration of a new pane. `store`: its own data store, `None` = the
/// shared one. wry ignores `data_store_identifier` when it is handed a
/// configuration, so the store is chosen here. `None` off the main thread, where
/// WebKit objects cannot be built.
pub(crate) fn pane_configuration(store: Option<[u8; 16]>) -> Option<Retained<WKWebViewConfiguration>> {
    let mtm = MainThreadMarker::new()?;
    unsafe {
        let config = WKWebViewConfiguration::new(mtm);
        config.setApplicationNameForUserAgent(Some(&NSString::from_str(&signature(safari_version()))));
        // Stores by identifier exist since macOS 14; older systems share one, as before.
        let own_stores: bool = msg_send![class!(WKWebsiteDataStore), respondsToSelector: sel!(dataStoreForIdentifier:)];
        if let Some(bytes) = store.filter(|_| own_stores) {
            let data = WKWebsiteDataStore::dataStoreForIdentifier(&NSUUID::from_bytes(bytes), mtm);
            config.setWebsiteDataStore(&data);
        }
        Some(config)
    }
}

/// Turn the ground of a pane on or off (see GROUND above).
pub(crate) fn set_ground(wv: &tauri::Webview, on: bool) {
    let _ = wv.with_webview(move |platform| unsafe {
        let view = platform.inner() as id;
        if view == nil {
            return;
        }
        let value: id = msg_send![class!(NSNumber), numberWithBool: on];
        let key = NSString::from_str("drawsBackground");
        let _: () = msg_send![view, setValue: value, forKey: &*key];
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_signature_is_safaris_with_the_version_of_this_mac() {
        let version = safari_version();
        assert!(is_version(version), "not a version: {version}");
        assert_eq!(signature("27.3"), "Version/27.3 Safari/605.1.15");
        assert_eq!(signature(version), format!("Version/{version} Safari/605.1.15"));
    }

    #[test]
    fn without_safari_the_system_says_the_version() {
        assert_eq!(safari_version_for_os(27, 3), "27.3");
        assert_eq!(safari_version_for_os(26, 0), "26.0");
        assert_eq!(safari_version_for_os(15, 4), "18.4");
        assert_eq!(safari_version_for_os(14, 0), "17.0");
    }

    #[test]
    fn only_a_version_reaches_the_signature() {
        for bad in ["", "27.", ".3", "27.3 beta", "27\r\nX: y"] {
            assert!(!is_version(bad), "accepted {bad:?}");
        }
    }
}
