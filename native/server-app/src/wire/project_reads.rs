//! The folder of a board id, asked again for every card of a beat. A board whose
//! folder has no direct match cost a `realpath` of every known project and of the
//! folders above it, card after card, for the same answer.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use topics_server_shared::ports::BoardIds;
use topics_server_shared::services::project_path_resolver::{resolve_project_path, AliasPathFinder, ProjectCandidate};
use topics_server_tasks::pure::board_base::project_id_for_path;

use crate::App;

/// The cards of one beat share a reading; the next beat makes its own.
const READING: Duration = Duration::from_secs(2);
/// How long a search among the same folders stands: only a link made on the disk moves it.
const SEARCH: Duration = Duration::from_secs(60);

pub(super) struct Ids;

impl BoardIds for Ids {
    fn project_id_for_path(&self, path: &str) -> String {
        project_id_for_path(path)
    }
}

struct Search {
    at: Instant,
    /// A miss is believed only once the folders were read after it was first asked.
    reading: Instant,
    found: Option<ProjectCandidate>,
}

struct Known {
    read_at: Instant,
    candidates: Arc<Vec<ProjectCandidate>>,
    searches: HashMap<String, Search>,
}

/// One memory per reader: each has its own list of folders.
#[derive(Default)]
pub(super) struct ProjectReads(Mutex<HashMap<&'static str, Known>>);

pub(super) fn install(app: &Arc<App>) {
    app.services.put(Arc::new(ProjectReads::default()));
}

impl ProjectReads {
    fn lock(&self) -> MutexGuard<'_, HashMap<&'static str, Known>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn read(&self, reader: &'static str, read: &dyn Fn() -> Option<Vec<ProjectCandidate>>) -> Option<(Instant, Arc<Vec<ProjectCandidate>>)> {
        let read_at = Instant::now();
        // Outside the lock: it asks the database and the disk.
        let fresh = read()?;
        let mut known = self.lock();
        match known.get_mut(reader) {
            // The same folders: what was searched among them still stands.
            Some(same) if *same.candidates == fresh => {
                same.read_at = read_at;
                Some((read_at, same.candidates.clone()))
            }
            _ => {
                let candidates = Arc::new(fresh);
                known.insert(reader, Known { read_at, candidates: candidates.clone(), searches: HashMap::new() });
                Some((read_at, candidates))
            }
        }
    }

    /// The folders `read` knows, read once per beat. A failed read is not kept.
    pub(super) fn candidates(&self, reader: &'static str, read: &dyn Fn() -> Option<Vec<ProjectCandidate>>) -> Option<Arc<Vec<ProjectCandidate>>> {
        let kept = self.lock().get(reader).filter(|k| k.read_at.elapsed() < READING).map(|k| k.candidates.clone());
        kept.or_else(|| self.read(reader, read).map(|(_, candidates)| candidates))
    }

    /// The project of a board id. One nobody knows is looked for in a reading of now
    /// before the answer is no: it may have been born a moment ago.
    pub(super) fn find(&self, reader: &'static str, project_id: &str, home: &Path, read: &dyn Fn() -> Option<Vec<ProjectCandidate>>) -> Option<ProjectCandidate> {
        if let Some(known) = self.lock().get(reader).filter(|k| k.read_at.elapsed() < READING) {
            if let Some(search) = known.searches.get(project_id).filter(|s| s.at.elapsed() < SEARCH) {
                if search.found.is_some() || search.reading == known.read_at {
                    return search.found.clone();
                }
            }
        }
        let (reading, candidates) = self.read(reader, read)?;
        if let Some(known) = self.lock().get_mut(reader).filter(|k| Arc::ptr_eq(&k.candidates, &candidates)) {
            if let Some(search) = known.searches.get_mut(project_id).filter(|s| s.at.elapsed() < SEARCH) {
                search.reading = reading;
                return search.found.clone();
            }
        }
        let mut aliases = AliasPathFinder::new(&home.to_string_lossy());
        let found = resolve_project_path(&Ids, project_id, &candidates, |path| aliases.alias_paths_of(path));
        if let Some(known) = self.lock().get_mut(reader).filter(|k| Arc::ptr_eq(&k.candidates, &candidates)) {
            known.searches.insert(project_id.to_string(), Search { at: Instant::now(), reading, found: found.clone() });
        }
        found
    }

    /// A project was just registered.
    pub(super) fn forget(&self) {
        self.lock().clear();
    }
}

#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};

    use super::*;

    fn folder(path: &str) -> ProjectCandidate {
        ProjectCandidate { path: path.into(), project_store_id: None }
    }

    #[test]
    fn the_cards_of_a_beat_read_the_folders_once() {
        let (reads, asked) = (ProjectReads::default(), Cell::new(0));
        let read = || {
            asked.set(asked.get() + 1);
            Some(vec![folder("/work/a"), folder("/work/b")])
        };
        let id = project_id_for_path("/work/b");
        for _ in 0..50 {
            assert_eq!(reads.find("t", &id, Path::new("/home"), &read), Some(folder("/work/b")));
            assert_eq!(reads.find("t", "nobody", Path::new("/home"), &read), None);
            assert_eq!(reads.candidates("t", &read).expect("read").len(), 2);
        }
        assert!(asked.get() <= 3, "{} readings for 150 questions", asked.get());
    }

    #[test]
    fn a_project_born_after_the_reading_is_found_at_the_first_question() {
        let (reads, folders) = (ProjectReads::default(), RefCell::new(vec![folder("/work/a")]));
        let read = || Some(folders.borrow().clone());
        let home = Path::new("/home");
        assert_eq!(reads.find("t", &project_id_for_path("/work/a"), home, &read), Some(folder("/work/a")));
        folders.borrow_mut().push(folder("/work/new"));
        assert_eq!(reads.find("t", &project_id_for_path("/work/new"), home, &read), Some(folder("/work/new")));
    }

    #[test]
    fn a_reading_that_failed_is_not_kept() {
        let reads = ProjectReads::default();
        assert!(reads.candidates("t", &|| None).is_none());
        assert_eq!(reads.candidates("t", &|| Some(vec![folder("/work/a")])).expect("read").len(), 1);
    }
}
