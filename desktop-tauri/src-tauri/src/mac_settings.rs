//! System settings read inside the process. The shell used to start `defaults` and `date` for them
//! every minute, from threads macOS runs at background priority: `posix_spawn` does the child's
//! set-up on the calling thread, so on a loaded Mac the child stayed half started for seconds, and
//! every program listing the processes of this computer waited for it.

use std::ffi::{c_char, c_void, CStr};

type Ref = *const c_void;

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFPreferencesAnyApplication: Ref;
    static kCFPreferencesCurrentUser: Ref;
    static kCFPreferencesAnyHost: Ref;

    fn CFStringCreateWithCString(alloc: Ref, s: *const c_char, enc: u32) -> Ref;
    fn CFStringGetCString(s: Ref, buf: *mut c_char, len: isize, enc: u32) -> u8;
    fn CFStringGetTypeID() -> usize;
    fn CFGetTypeID(r: Ref) -> usize;
    fn CFRelease(r: Ref);
    fn CFPreferencesSynchronize(app: Ref, user: Ref, host: Ref) -> u8;
    fn CFPreferencesCopyValue(key: Ref, app: Ref, user: Ref, host: Ref) -> Ref;
    fn CFTimeZoneResetSystem();
    fn CFTimeZoneCopySystem() -> Ref;
    fn CFTimeZoneGetSecondsFromGMT(zone: Ref, at: f64) -> f64;
    fn CFAbsoluteTimeGetCurrent() -> f64;
}

const UTF8: u32 = 0x0800_0100;

/// True when the system appearance is Light.
pub(crate) fn system_is_light() -> bool {
    // SAFETY: a constant CoreFoundation exports, the domain `defaults -g` reads.
    let global = unsafe { kCFPreferencesAnyApplication };
    style_is_light(string_pref(global, c"AppleInterfaceStyle").as_deref())
}

/// Light unless the style says «Dark»: macOS leaves the key unset in the light appearance, and a
/// value that cannot be read counts as unset.
fn style_is_light(style: Option<&str>) -> bool {
    !style.is_some_and(|s| s.contains("Dark"))
}

/// The current user's string value of `key` in the preferences domain `app`, as it is NOW.
/// CoreFoundation keeps a copy of the preferences in the process. The synchronize is the documented
/// way to drop it and read what another process wrote (System Settings switching the theme), so
/// the switch does not depend on a change notification reaching a napping app.
fn string_pref(app: Ref, key: &CStr) -> Option<String> {
    // SAFETY: `app` is a live CFString, `key` is NUL terminated, and every object created or copied
    // here is released once.
    unsafe {
        let key = CFStringCreateWithCString(std::ptr::null(), key.as_ptr(), UTF8);
        if key.is_null() {
            return None;
        }
        CFPreferencesSynchronize(app, kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
        let value = CFPreferencesCopyValue(key, app, kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
        CFRelease(key);
        if value.is_null() {
            return None;
        }
        let mut buf = [0 as c_char; 64];
        let read = CFGetTypeID(value) == CFStringGetTypeID()
            && CFStringGetCString(value, buf.as_mut_ptr(), buf.len() as isize, UTF8) != 0;
        CFRelease(value);
        read.then(|| CStr::from_ptr(buf.as_ptr()).to_string_lossy().into_owned())
    }
}

/// Seconds this computer's clock is ahead of UTC right now, what `date +%z` says.
pub(crate) fn utc_offset_secs() -> i64 {
    // SAFETY: the zone is copied and released here.
    unsafe {
        // The system zone is cached in the process: reset it, so a flight is seen without a restart.
        CFTimeZoneResetSystem();
        let zone = CFTimeZoneCopySystem();
        if zone.is_null() {
            return 0;
        }
        let secs = CFTimeZoneGetSecondsFromGMT(zone, CFAbsoluteTimeGetCurrent());
        CFRelease(zone);
        secs as i64
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn only_a_style_that_says_dark_is_dark() {
        assert!(!style_is_light(Some("Dark")));
        assert!(style_is_light(None), "unset or unreadable is the light appearance");
        assert!(style_is_light(Some("")));
        assert!(style_is_light(Some("Light")));
    }

    /// Goes red when a value written by ANOTHER process is not seen by the next read, which is how
    /// a theme switched in System Settings reaches this one. A domain of its own: the test does not
    /// touch the appearance of the Mac it runs on.
    #[test]
    fn a_change_made_by_another_process_is_seen_by_the_next_read() {
        let domain = format!("io.armonia.topics.settings-test.{}", std::process::id());
        let name = std::ffi::CString::new(domain.clone()).unwrap();
        // SAFETY: NUL terminated; released at the end of the test.
        let app = unsafe { CFStringCreateWithCString(std::ptr::null(), name.as_ptr(), UTF8) };
        let defaults = |args: &[&str]| assert!(Command::new("defaults").args(args).status().unwrap().success());
        let read = || string_pref(app, c"Style");

        assert_eq!(read(), None, "a missing value");
        defaults(&["write", &domain, "Style", "Dark"]);
        let dark = read();
        defaults(&["write", &domain, "Style", "Light"]);
        let light = read();
        defaults(&["write", &domain, "Style", "-int", "1"]);
        let number = read();
        defaults(&["delete", &domain]);
        let gone = read();
        // SAFETY: created above.
        unsafe { CFRelease(app) };

        assert_eq!(dark.as_deref(), Some("Dark"));
        assert_eq!(light.as_deref(), Some("Light"));
        assert_eq!(number, None, "a value that is not a string is unreadable");
        assert_eq!(gone, None);
    }

    #[test]
    fn the_offset_is_the_one_date_prints() {
        let out = Command::new("date").arg("+%z").output().unwrap();
        let z = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let sign = if z.starts_with('-') { -1 } else { 1 };
        let want = sign * (z[1..3].parse::<i64>().unwrap() * 3600 + z[3..5].parse::<i64>().unwrap() * 60);
        assert_eq!(utc_offset_secs(), want);
    }
}
