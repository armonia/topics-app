//! The broker of this server on the real machine, and the way a command of a
//! Topics session stands in its line (`server/services/heavy-slot-default.ts`).
//! Everything here fails open: a broker error means the command just starts.

use std::sync::{Arc, Mutex, PoisonError};

use tokio::sync::watch;

use super::heavy_slot::{heavy_slots_for, HeavyPressure, HeavySlotBroker, HeavySlotConfig, HEAVY_SLOT_DEFAULTS};
use crate::capacity::memory::available_mem_gb;
use crate::capacity::num;
use crate::ports::{HeavySlotClient, HeavySlotHost, HeavySlotMachine};

/// Is a process with this pid there, whoever owns it? A pid no system can have is not.
pub fn pid_alive(pid: i64) -> bool {
    i32::try_from(pid).is_ok_and(probe)
}

#[cfg(unix)]
fn probe(pid: i32) -> bool {
    // SAFETY: signal 0 delivers nothing, it only checks the process.
    let found = unsafe { libc::kill(pid, 0) } == 0;
    found || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(windows)]
fn probe(pid: i32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ACCESS_DENIED, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    let Ok(pid) = u32::try_from(pid) else { return false };
    // SAFETY: the handle is checked before it is used and closed once.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return GetLastError() == ERROR_ACCESS_DENIED;
        }
        let mut code = 0;
        let read = GetExitCodeProcess(process, &mut code) != 0;
        CloseHandle(process);
        read && code == STILL_ACTIVE as u32
    }
}

/// The machine the server runs on.
pub struct ServerMachine<H>(pub H);

impl<H: HeavySlotHost> HeavySlotMachine for ServerMachine<H> {
    fn now_ms(&self) -> i64 {
        self.0.now_ms() as i64
    }
    fn pressure(&self) -> HeavyPressure {
        if pressure_off() {
            return HeavyPressure::UNMEASURED;
        }
        // Zero on Windows means "not measured", and reads as no block.
        let load = Some(self.0.load1()).filter(|load| *load > 0.0);
        HeavyPressure {
            // Off macOS the `vm_stat` probe is absent: fall back to what the OS calls free.
            available_mem_gb: Some(available_mem_gb(&self.0).unwrap_or_else(|| self.0.free_mem_bytes() / 1e9)),
            cpu_pct: self.0.cpu_pct(None).unwrap_or(None),
            load_per_core: load.map(|load| load / self.0.cores().max(1.0)),
        }
    }
    fn alive(&self, pid: i64) -> bool {
        pid_alive(pid)
    }
}

/// The one broker of the machine. Whoever mounts the routes keeps it behind one
/// lock: a second one would be a private line with places of its own.
pub fn default_heavy_slot_broker<H: HeavySlotHost>(host: H) -> HeavySlotBroker<ServerMachine<H>> {
    let max_slots = heavy_slots_for(host.cores() as usize);
    HeavySlotBroker::new(ServerMachine(host), HeavySlotConfig { max_slots, ..HEAVY_SLOT_DEFAULTS })
}

/// `TOPICS_HEAVY_SLOT_PRESSURE=off`: the contract tests compare one answer on every
/// machine, and a CI runner at 1.9 load per core would answer "waiting" for as long
/// as it is asked.
pub fn pressure_off() -> bool {
    std::env::var("TOPICS_HEAVY_SLOT_PRESSURE").is_ok_and(|v| v == "off")
}

const DEFAULT_MAX_WAIT_MS: f64 = 600_000.0;

/// `TOPICS_HEAVY_MAX_WAIT_MS`: 0 turns the line off.
pub fn heavy_max_wait_ms(raw: Option<&str>) -> f64 {
    let n = raw.filter(|raw| !raw.is_empty()).map_or(f64::NAN, num::parse);
    if n.is_finite() && n >= 0.0 {
        n.trunc()
    } else {
        DEFAULT_MAX_WAIT_MS
    }
}

/// The port of the server: `BUN_PORT`, then `PORT`, then 3333.
pub fn heavy_port(bun_port: Option<&str>, port: Option<&str>) -> String {
    [bun_port, port].into_iter().flatten().find(|p| !p.is_empty()).unwrap_or("3333").to_string()
}

/// The server's line as the commands of this process reach it.
pub struct HeavyCommandLine<C> {
    client: Arc<C>,
    max_wait_ms: f64,
    port: String,
    /// Kept once found: a turn asks for it on every heavy command.
    base: Mutex<Option<String>>,
}

/// A place in the line. It is given back by [`CommandLease::release`], or by the
/// broker when this process dies.
pub struct CommandLease<C: HeavySlotClient> {
    client: Arc<C>,
    lease: C::Lease,
}

impl<C: HeavySlotClient> CommandLease<C> {
    /// Does not wait for the answer. Needs a tokio runtime.
    pub fn release(self) {
        tokio::spawn(async move { self.client.release(self.lease).await });
    }
}

impl<C: HeavySlotClient> HeavyCommandLine<C> {
    pub fn new(client: C, max_wait_ms: f64, port: String) -> Self {
        Self { client: Arc::new(client), max_wait_ms, port, base: Mutex::default() }
    }

    /// Reads the wait and the port from the environment.
    pub fn from_env(client: C) -> Self {
        let read = |key: &str| std::env::var(key).ok();
        let port = heavy_port(read("BUN_PORT").as_deref(), read("PORT").as_deref());
        Self::new(client, heavy_max_wait_ms(read("TOPICS_HEAVY_MAX_WAIT_MS").as_deref()), port)
    }

    async fn server_base(&self) -> Option<String> {
        let found = self.base.lock().unwrap_or_else(PoisonError::into_inner).clone();
        if found.is_some() {
            return found;
        }
        let base = self.client.resolve_base(&self.port).await.ok().flatten().filter(|base| !base.is_empty())?;
        *self.base.lock().unwrap_or_else(PoisonError::into_inner) = Some(base.clone());
        Some(base)
    }

    /// Waits for a place in the server's line. `None` = the command just runs:
    /// line off, wait past the deadline, stop, server unreachable, any error.
    ///
    /// `stop` turns true once. As in Bun, a stop that lands while the server is
    /// being looked for is not heard: the listener is added after it.
    pub async fn acquire(&self, label: &str, stop: Option<watch::Receiver<bool>>) -> Option<CommandLease<C>> {
        if self.max_wait_ms <= 0.0 || stop.as_ref().is_some_and(|stop| *stop.borrow()) {
            return None;
        }
        let base = self.server_base().await?;
        let (client, label, max_wait_ms) = (self.client.clone(), label.to_string(), self.max_wait_ms);
        let stopped = async move {
            let Some(mut stop) = stop.filter(|stop| !*stop.borrow()) else { return std::future::pending().await };
            if stop.wait_for(|stopped| *stopped).await.is_err() {
                std::future::pending::<()>().await;
            }
        };
        let asking = client.clone();
        let mut pending = tokio::spawn(async move { asking.acquire(&base, &label, max_wait_ms).await });
        tokio::select! {
            biased;
            lease = &mut pending => lease.ok().flatten().map(|lease| CommandLease { client, lease }),
            () = stopped => {
                // A place granted after the stop would be held for nothing: give it back as soon as it lands.
                tokio::spawn(async move {
                    if let Some(lease) = pending.await.ok().flatten() {
                        client.release(lease).await;
                    }
                });
                None
            }
        }
    }
}
