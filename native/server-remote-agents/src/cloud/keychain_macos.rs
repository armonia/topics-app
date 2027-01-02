use std::ffi::c_void;

#[link(name = "Security", kind = "framework")]
extern "C" {
    fn SecKeychainCopyDefault(keychain: *mut *mut c_void) -> i32;
    fn SecKeychainGetStatus(keychain: *mut c_void, status: *mut u32) -> i32;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(object: *const c_void);
}

/// `kSecUnlockStateStatus`.
const UNLOCKED: u32 = 1;

pub fn default_keychain_unlocked() -> Option<bool> {
    let mut keychain = std::ptr::null_mut();
    let mut status = 0;
    // SAFETY: both calls write only into the locals above, and the reference
    // the first one hands over is released once, here.
    unsafe {
        if SecKeychainCopyDefault(&mut keychain) != 0 || keychain.is_null() {
            return None;
        }
        let answer = SecKeychainGetStatus(keychain, &mut status);
        CFRelease(keychain);
        (answer == 0).then_some(status & UNLOCKED != 0)
    }
}
