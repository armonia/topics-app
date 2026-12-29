//! Who holds the memory outside Topics (`createMemoryOwnersReader`), so a card
//! held back for memory can name the applications that have it.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use topics_server_metering::machine::fleet;
use topics_server_prompt::memory_gate::{self as gate, MemoryFamily, OwnersInput, PsMemRow};

use crate::App;

/// A reading older than this is asked again.
const FRESH: Duration = Duration::from_secs(30);
/// Past this the list is dropped: it would name an application already quit.
const STALE: Duration = Duration::from_millis(gate::OWNERS_STALE_MS as u64);
const PS_DEADLINE: Duration = Duration::from_secs(5);

#[derive(Default)]
pub(crate) struct Owners {
    latest: Mutex<Option<(Instant, Vec<MemoryFamily>)>>,
    asked: Mutex<Option<Instant>>,
    sampling: AtomicBool,
}

impl Owners {
    fn kept(&self) -> Vec<MemoryFamily> {
        let latest = self.latest.lock().unwrap_or_else(PoisonError::into_inner);
        latest.as_ref().filter(|(at, _)| at.elapsed() < STALE).map(|(_, families)| families.clone()).unwrap_or_default()
    }

    /// The last reading, without waiting; an old one starts the next on a thread of its own.
    pub(crate) fn latest(self: &Arc<Self>, app: &Arc<App>) -> Vec<MemoryFamily> {
        // Only macOS is measured, as in Bun.
        if cfg!(target_os = "macos") && self.due() && !self.sampling.swap(true, Ordering::SeqCst) {
            let (me, app) = (self.clone(), app.clone());
            let spawned = std::thread::Builder::new().name("memory-owners".into()).spawn(move || {
                me.sample(read_ps().as_deref(), &markers(&app), &fleet::responsible_pid, &fleet::proc_footprint_kb);
                me.sampling.store(false, Ordering::SeqCst);
            });
            if spawned.is_err() {
                self.sampling.store(false, Ordering::SeqCst);
            }
        }
        self.kept()
    }

    fn due(&self) -> bool {
        let mut asked = self.asked.lock().unwrap_or_else(PoisonError::into_inner);
        let due = asked.is_none_or(|at| at.elapsed() >= FRESH);
        if due {
            *asked = Some(Instant::now());
        }
        due
    }

    /// A `ps` that says nothing keeps the last answer: under thrash a fork times
    /// out, and that is not "nobody is holding memory".
    fn sample(&self, ps: Option<&str>, markers: &[String], owner_of: &dyn Fn(i64) -> Option<i64>, footprint_kb: &dyn Fn(i64) -> Option<f64>) {
        let Some(ps) = ps else { return };
        let rows: Vec<PsMemRow> = gate::parse_ps_mem_rows(ps).into_iter().map(|row| PsMemRow { footprint_kb: footprint_kb(row.pid), ..row }).collect();
        if rows.is_empty() {
            return;
        }
        let families = gate::memory_owners(&OwnersInput {
            rows: &rows,
            self_pid: i64::from(std::process::id()),
            our_markers: markers,
            owner_of,
            top: gate::OWNER_TOP_N,
            floor_gb: gate::OWNER_FLOOR_GB,
        });
        *self.latest.lock().unwrap_or_else(PoisonError::into_inner) = Some((Instant::now(), families));
    }
}

fn read_ps() -> Option<String> {
    let out = topics_server_files::exec::run(&[gate::PS_BIN, "-Ao", "pid=,ppid=,rss=,command="], Default::default(), PS_DEADLINE).ok()?;
    out.ok().then_some(out.stdout)
}

/// The roots everything of ours is born from: the checkout, the worktrees and the two app bundles.
fn markers(app: &Arc<App>) -> Vec<String> {
    let mut marks = vec![app.root.to_string_lossy().into_owned()];
    marks.extend(gate::OUR_APP_MARKERS.map(str::to_string));
    marks.push(crate::wire::worktrees::host::Neighbours::new(app).root().to_string_lossy().into_owned());
    marks
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reading_names_the_applications_outside_topics() {
        let owners = Owners::default();
        let table = " 2779     1 245728 /Applications/Dia.app/Contents/MacOS/Dia\n\
 3554  2779 876544 /Applications/Dia.app/Contents/Frameworks/Helpers/Dia Helper\n\
 5629   981 889968 /Users/tester/.bun/bin/bun run /Users/tester/Projects/topics-app/server.ts";
        let markers = ["/Users/tester/Projects/topics-app".to_string()];
        owners.sample(Some(table), &markers, &|_| None, &|_| None);
        let named: Vec<(String, u64)> = owners.kept().into_iter().map(|f| (f.name, f.procs)).collect();
        assert_eq!(named, [("Dia".to_string(), 2)]);
        owners.sample(None, &markers, &|_| None, &|_| None);
        assert_eq!(owners.kept().len(), 1, "a mute ps keeps the last answer");
    }
}
