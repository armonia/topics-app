//! Who holds the memory, by the code that asked for it. A trial build only
//! (`--features memory-profile`): the program people run has the plain allocator.
//!
//! One allocation every [`STEP`] bytes is noted with its stack, and forgotten when it is
//! freed: what is noted at any moment is what is held, in proportion. `/proc`, `footprint`
//! and jemalloc itself say how much, never who; jemalloc's own profile names nobody on macOS.
//!
//! `TOPICS_MEMORY_PROFILE=<file>` switches it on at the start; the file is written again every
//! minute. `scripts/ops/server-profile.py --memory <file>` gives the names.

use std::alloc::{GlobalAlloc, Layout};
use std::cell::Cell;
use std::collections::HashMap;
use std::ffi::{c_char, c_int, c_void};
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

pub const SWITCH: &str = "TOPICS_MEMORY_PROFILE";
/// Small enough to see a holder of a few megabytes, rare enough not to be felt.
const STEP: isize = 256 * 1024;
const DEPTH: usize = 48;
const EVERY: Duration = Duration::from_secs(60);
/// Stacks written, the largest first.
const SHOWN: usize = 400;

/// Held at the peak of the last minute matters as much as held now.
struct Noted {
    weight: usize,
    depth: usize,
    stack: [usize; DEPTH],
}

static ON: AtomicBool = AtomicBool::new(false);
static NOTED: Mutex<Option<HashMap<usize, Noted>>> = Mutex::new(None);
/// How many noted addresses fall in each slot: nearly every address freed falls in an empty
/// one, and takes no lock.
static SLOTS: [AtomicU16; 1 << 16] = [const { AtomicU16::new(0) }; 1 << 16];

thread_local! {
    static LEFT: Cell<isize> = const { Cell::new(STEP) };
    /// Noting allocates too.
    static NOTING: Cell<bool> = const { Cell::new(false) };
}

extern "C" {
    fn backtrace(buffer: *mut *mut c_void, size: c_int) -> c_int;
}

fn noted() -> MutexGuard<'static, Option<HashMap<usize, Noted>>> {
    NOTED.lock().unwrap_or_else(PoisonError::into_inner)
}

fn slot(at: usize) -> &'static AtomicU16 {
    let mixed = (at >> 4).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    &SLOTS[(mixed >> 48) & 0xFFFF]
}

/// Runs `work` unless this thread is already noting, or is going away.
fn noting<T>(work: impl FnOnce() -> T) -> Option<T> {
    if NOTING.try_with(|busy| busy.replace(true)).unwrap_or(true) {
        return None;
    }
    let done = work();
    let _ = NOTING.try_with(|busy| busy.set(false));
    Some(done)
}

#[cold]
fn note(at: usize, weight: usize) {
    noting(|| {
        let mut frames = [std::ptr::null_mut::<c_void>(); DEPTH];
        // SAFETY: the buffer holds `DEPTH` pointers, and at most as many are written.
        let depth = unsafe { backtrace(frames.as_mut_ptr(), DEPTH as c_int) }.clamp(0, DEPTH as c_int) as usize;
        keep(at, Noted { weight, depth, stack: frames.map(|frame| frame as usize) });
    });
}

fn keep(at: usize, what: Noted) {
    slot(at).fetch_add(1, Ordering::Relaxed);
    if noted().get_or_insert_default().insert(at, what).is_some() {
        slot(at).fetch_sub(1, Ordering::Relaxed);
    }
}

fn given(at: *mut u8, size: usize) {
    if at.is_null() || !ON.load(Ordering::Relaxed) {
        return;
    }
    let size = size as isize;
    let due = LEFT.try_with(|left| {
        let now = left.get() - size;
        // A large one stands for itself, a small one for all those since the last noted.
        left.set(if now > 0 { now } else { STEP });
        now <= 0
    });
    if due.unwrap_or(false) {
        note(at as usize, size.max(STEP) as usize);
    }
}

/// Before the memory goes back: after, another thread may be given the same address.
fn taken(at: *mut u8) -> Option<Noted> {
    if slot(at as usize).load(Ordering::Relaxed) == 0 {
        return None;
    }
    noting(|| {
        let found = noted().as_mut()?.remove(&(at as usize))?;
        slot(at as usize).fetch_sub(1, Ordering::Relaxed);
        Some(found)
    })
    .flatten()
}

/// `A`, with one allocation every [`STEP`] bytes noted.
pub struct Profiled<A>(pub A);

// SAFETY: every call is passed on to `A` as it came, and what it answers is given back.
unsafe impl<A: GlobalAlloc> GlobalAlloc for Profiled<A> {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let at = self.0.alloc(layout);
        given(at, layout.size());
        at
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let at = self.0.alloc_zeroed(layout);
        given(at, layout.size());
        at
    }

    unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
        drop(taken(at));
        self.0.dealloc(at, layout);
    }

    unsafe fn realloc(&self, at: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        let before = taken(at);
        let new = self.0.realloc(at, layout, size);
        match before {
            // It failed: the old one is still there.
            Some(known) if new.is_null() => drop(noting(|| keep(at as usize, known))),
            Some(known) => {
                let weight = (known.weight as f64 * size as f64 / layout.size().max(1) as f64) as usize;
                noting(|| keep(new as usize, Noted { weight, ..known }));
            }
            None => given(new, size.saturating_sub(layout.size())),
        }
        new
    }
}

/// Where the program sits in memory, to read its addresses in its symbols.
fn program_base() -> usize {
    #[repr(C)]
    struct Found {
        file: *const c_char,
        base: *mut c_void,
        symbol: *const c_char,
        address: *mut c_void,
    }
    extern "C" {
        fn dladdr(address: *const c_void, found: *mut Found) -> c_int;
    }
    let mut found = Found { file: std::ptr::null(), base: std::ptr::null_mut(), symbol: std::ptr::null(), address: std::ptr::null_mut() };
    // SAFETY: an address of this very program, and a place for the answer.
    if unsafe { dladdr(program_base as *const c_void, &mut found) } == 0 {
        return 0;
    }
    found.base as usize
}

/// One line per stack, the largest first: bytes held, how many were noted, the addresses from
/// the innermost out.
pub fn report() -> String {
    let (mut by_stack, mut all) = (HashMap::<Vec<usize>, (usize, usize)>::new(), 0);
    // Only the copy is made under the lock: writing it out asks for memory.
    let held: Vec<(Vec<usize>, usize)> = noting(|| noted().iter().flat_map(HashMap::values).map(|n| (n.stack[..n.depth].to_vec(), n.weight)).collect()).unwrap_or_default();
    for (stack, weight) in held {
        all += weight;
        let entry = by_stack.entry(stack).or_default();
        *entry = (entry.0 + weight, entry.1 + 1);
    }
    let mut stacks: Vec<_> = by_stack.into_iter().collect();
    stacks.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let program = std::env::current_exe().map(|path| path.display().to_string()).unwrap_or_default();
    let mut out = format!("memory-profile 1\nprogram {program}\nbase {:#x}\nheld {all}\n", program_base());
    for (stack, (weight, count)) in stacks.iter().take(SHOWN) {
        let _ = write!(out, "{weight} {count}");
        for address in stack {
            let _ = write!(out, " {address:#x}");
        }
        out.push('\n');
    }
    out
}

/// Written beside and moved in place: who reads it never finds half of it.
fn write_to(file: &Path) -> std::io::Result<()> {
    let half = file.with_extension("half");
    std::fs::write(&half, report())?;
    std::fs::rename(half, file)
}

pub fn switch(on: bool) {
    ON.store(on, Ordering::SeqCst);
}

/// At the start of the program, before its first thread.
pub fn start() {
    let Some(file) = std::env::var_os(SWITCH).filter(|f| !f.is_empty()).map(PathBuf::from) else { return };
    switch(true);
    eprintln!("[memory-profile] on: who holds the memory is written to {} every minute", file.display());
    let run = move || loop {
        let round = Instant::now();
        if let Err(error) = write_to(&file) {
            eprintln!("[memory-profile] {}: {error}", file.display());
        }
        std::thread::sleep(EVERY.saturating_sub(round.elapsed()));
    };
    if let Err(error) = std::thread::Builder::new().name("memory-profile".into()).spawn(run) {
        eprintln!("[memory-profile] {error}");
    }
}
