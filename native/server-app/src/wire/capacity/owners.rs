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
        // Only macOS is measured, as in Bun. Tests run the same path where CI runs them.
        if cfg!(any(target_os = "macos", test)) && self.due() && !self.sampling.swap(true, Ordering::SeqCst) {
            let (sampling, app) = (Sampling(self.clone()), app.clone());
            // A thread that cannot start drops the closure, and the guard with it.
            let spawned = std::thread::Builder::new().name("memory-owners".into()).spawn(move || {
                sampling.0.sample(read_ps().as_deref(), &markers(&app), &fleet::responsible_pid, &fleet::proc_footprint_kb);
            });
            if let Err(error) = spawned {
                eprintln!("[memory-owners] thread: {error}");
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

/// The reading in flight. Freed on drop, so a reading that panics costs that one
/// and not every one after it.
struct Sampling(Arc<Owners>);

impl Drop for Sampling {
    fn drop(&mut self) {
        self.0.sampling.store(false, Ordering::SeqCst);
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
    marks.push(crate::wire::worktrees::host::worktree_root_in(&app.ctx.db).to_string_lossy().into_owned());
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

    #[test]
    fn a_reading_that_panics_frees_the_next_one() {
        let owners = Arc::new(Owners::default());
        owners.sampling.store(true, Ordering::SeqCst);
        let reading = Sampling(owners.clone());
        let ended = std::thread::spawn(move || {
            let _reading = reading;
            panic!("a broken reading");
        })
        .join();
        assert!(ended.is_err() && !owners.sampling.load(Ordering::SeqCst));
    }

    /// Through `latest` with a real server, the way the dispatcher asks: the
    /// reading is taken and the next one can start.
    // @covers KANBAN-75
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn latest_takes_a_reading_on_its_own_thread_and_frees_the_next_one() {
        let app = crate::wire::nodes::test_app("memory-owners");
        let owners = Arc::new(Owners::default());
        owners.latest(&app);
        let deadline = Instant::now() + Duration::from_secs(20);
        while owners.sampling.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!owners.sampling.load(Ordering::SeqCst), "the sampling thread never finished");
        assert!(owners.latest.lock().unwrap_or_else(PoisonError::into_inner).is_some(), "no reading was stored");
    }
}
