//! Memory given back to the system once a request is over.
//!
//! A big board is some ten megabytes of small pieces, built and dropped on
//! whichever thread is free. The allocators of the systems keep what each thread
//! freed: under a mixed load the server held three times what it used. jemalloc
//! returns unused pages by age, here after a second. Its own thread for that does
//! not exist on macOS, so [`start`] asks for it on every system.

/// Four arenas, however many cores: each one keeps pages of its own.
#[cfg(not(target_env = "msvc"))]
pub const CONFIG: &[u8] = b"narenas:4,dirty_decay_ms:1000,muzzy_decay_ms:0\0";

#[cfg(not(target_env = "msvc"))]
const EVERY: std::time::Duration = std::time::Duration::from_secs(1);

/// Returns the pages left unused for longer than the age of [`CONFIG`]. Without
/// it an arena gives back only while somebody allocates from it.
#[cfg(not(target_env = "msvc"))]
fn give_back() -> bool {
    // 4096 is `MALLCTL_ARENAS_ALL`.
    let name = c"arena.4096.decay";
    // SAFETY: the name ends with a zero, and this control reads and writes nothing.
    unsafe { tikv_jemalloc_sys::mallctl(name.as_ptr(), std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), 0) == 0 }
}

/// Whether the allocator took [`CONFIG`]: a linker that drops it leaves the
/// defaults, ten seconds and four arenas per core, and says nothing.
#[cfg(not(target_env = "msvc"))]
fn configured() -> bool {
    let mut age: isize = 0;
    let mut size = std::mem::size_of::<isize>();
    // SAFETY: the name ends with a zero, and the control writes one `ssize_t`.
    let answer = unsafe {
        tikv_jemalloc_sys::mallctl(c"opt.dirty_decay_ms".as_ptr(), std::ptr::from_mut(&mut age).cast(), &mut size, std::ptr::null_mut(), 0)
    };
    answer == 0 && age == 1000
}

#[cfg(not(target_env = "msvc"))]
pub fn start() {
    if !configured() {
        eprintln!("[memory] the allocator runs with its defaults: more memory stays with the server");
    }
    let run = || loop {
        std::thread::sleep(EVERY);
        if !give_back() {
            return eprintln!("[memory] unused pages cannot be given back: they stay with the server");
        }
    };
    if let Err(error) = std::thread::Builder::new().name("memory".into()).spawn(run) {
        eprintln!("[memory] {error}");
    }
}

/// jemalloc does not build with MSVC: Windows keeps its own allocator.
#[cfg(target_env = "msvc")]
pub fn start() {}

/// SQLite allocates in C, past the allocator of the binary: page caches and the
/// rows of every query would stay with the system's own. Before any connection.
#[cfg(not(target_env = "msvc"))]
pub fn give_sqlite_the_allocator() {
    use std::ffi::{c_int, c_void};

    use tikv_jemalloc_sys as je;
    use topics_server_core::rusqlite::ffi;

    // SQLite never asks for a negative size, nor frees what it did not get from here.
    unsafe extern "C" fn allocate(bytes: c_int) -> *mut c_void {
        je::malloc(bytes as usize)
    }
    unsafe extern "C" fn free(at: *mut c_void) {
        je::free(at);
    }
    unsafe extern "C" fn resize(at: *mut c_void, bytes: c_int) -> *mut c_void {
        je::realloc(at, bytes as usize)
    }
    unsafe extern "C" fn size(at: *mut c_void) -> c_int {
        if at.is_null() { 0 } else { je::malloc_usable_size(at) as c_int }
    }
    unsafe extern "C" fn round_up(bytes: c_int) -> c_int {
        c_int::try_from(je::nallocx(bytes.max(1) as usize, 0)).unwrap_or(bytes)
    }
    unsafe extern "C" fn init(_: *mut c_void) -> c_int {
        ffi::SQLITE_OK
    }
    unsafe extern "C" fn shutdown(_: *mut c_void) {}

    let methods = ffi::sqlite3_mem_methods {
        xMalloc: Some(allocate),
        xFree: Some(free),
        xRealloc: Some(resize),
        xSize: Some(size),
        xRoundup: Some(round_up),
        xInit: Some(init),
        xShutdown: Some(shutdown),
        pAppData: std::ptr::null_mut(),
    };
    // SAFETY: SQLite copies the table, and these functions keep the contract of `sqlite3_mem_methods`.
    let answer = unsafe { ffi::sqlite3_config(ffi::SQLITE_CONFIG_MALLOC, std::ptr::from_ref(&methods)) };
    if answer != ffi::SQLITE_OK {
        eprintln!("[memory] SQLite keeps the allocator of the system: {answer}");
    }
}

#[cfg(target_env = "msvc")]
pub fn give_sqlite_the_allocator() {}
