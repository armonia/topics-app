//! The two local clocks the lease counts its elapsed time on
//! (`primary-lease-clocks.ts`): one that keeps counting while the system
//! sleeps, and the system clock. Windows has none and never holds the lease.

pub trait ElapsedClocks: Send + Sync {
    /// Counts suspend and sleep.
    fn suspend_aware_ms(&self) -> f64;
    /// The system clock: only a second opinion.
    fn wall_ms(&self) -> f64;
}

pub struct SystemClocks;

/// `systemClocks()`: `None` where no clock counts a suspend.
pub fn system_clocks() -> Option<SystemClocks> {
    suspend_aware_ms().map(|_| SystemClocks)
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn suspend_aware_ms() -> Option<f64> {
    let mut spec = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    // SAFETY: `spec` is a valid out pointer for the whole call.
    let status = unsafe { libc::clock_gettime(libc::CLOCK_BOOTTIME, &mut spec) };
    (status == 0).then(|| spec.tv_sec as f64 * 1e3 + spec.tv_nsec as f64 / 1e6)
}

#[cfg(target_os = "macos")]
fn suspend_aware_ms() -> Option<f64> {
    #[repr(C)]
    struct Timebase {
        numer: u32,
        denom: u32,
    }
    extern "C" {
        fn mach_continuous_time() -> u64;
        fn mach_timebase_info(info: *mut Timebase) -> i32;
    }
    let mut base = Timebase { numer: 0, denom: 0 };
    // SAFETY: `base` is a valid out pointer; the other call takes nothing.
    let (status, ticks) = unsafe { (mach_timebase_info(&mut base), mach_continuous_time()) };
    (status == 0 && base.denom != 0).then(|| ticks as f64 * (f64::from(base.numer) / f64::from(base.denom)) / 1e6)
}

#[cfg(not(any(target_os = "linux", target_os = "android", target_os = "macos")))]
fn suspend_aware_ms() -> Option<f64> {
    None
}

impl ElapsedClocks for SystemClocks {
    fn suspend_aware_ms(&self) -> f64 {
        suspend_aware_ms().unwrap_or(0.0)
    }
    fn wall_ms(&self) -> f64 {
        topics_server_core::js::now_ms() as f64
    }
}
