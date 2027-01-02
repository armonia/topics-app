//! What the parity test cannot drive line by line: caches with their own clock,
//! the file watcher and the automatic trash.

use std::sync::atomic::{AtomicI64, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;
use topics_server_system_around::housekeeping::file_tree::FileTreeCache;
use topics_server_system_around::housekeeping::own_ignored::{find_own_ignored_file, OwnIgnored};
use topics_server_system_around::housekeeping::ports::ProjectWatchHost;
use topics_server_system_around::housekeeping::state::{StaleCache, StaleOptions};
use topics_server_system_around::housekeeping::watcher::{ProjectWatchers, MAX_WATCHERS};

fn scratch(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("topics-housekeeping-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn a_tree_is_trusted_longer_while_watched_and_dropped_on_invalidation() {
    let cache = FileTreeCache::<u32>::default();
    let now = AtomicI64::new(0);
    let walks = AtomicUsize::new(0);
    let get = |root: &str| {
        cache
            .get(root, 1, || Ok(walks.fetch_add(1, Ordering::SeqCst) as u32), || now.load(Ordering::SeqCst))
            .map(|t| *t)
    };
    assert_eq!(get("/p"), Ok(0));
    now.store(4_999, Ordering::SeqCst);
    assert_eq!(get("/p"), Ok(0));
    now.store(5_000, Ordering::SeqCst);
    assert_eq!(get("/p"), Ok(1));
    cache.set_watched("/p", true);
    now.store(64_999, Ordering::SeqCst);
    assert_eq!(get("/p"), Ok(1));
    now.store(65_000, Ordering::SeqCst);
    assert_eq!(get("/p"), Ok(2));
    cache.invalidate("/p");
    assert_eq!(get("/p"), Ok(3));
    assert_eq!(cache.get("/q", 1, || Err("unreadable".to_owned()), || 0).map(|t| *t), Err("unreadable".to_owned()));
}

#[test]
fn concurrent_readers_share_one_walk_and_an_invalidated_one_is_not_kept() {
    let cache = Arc::new(FileTreeCache::<u32>::default());
    let walks = Arc::new(AtomicUsize::new(0));
    let readers: Vec<_> = (0..4)
        .map(|_| {
            let (cache, walks) = (cache.clone(), walks.clone());
            std::thread::spawn(move || {
                *cache
                    .get("/p", 1, || {
                        std::thread::sleep(Duration::from_millis(100));
                        Ok(walks.fetch_add(1, Ordering::SeqCst) as u32)
                    }, || 0)
                    .unwrap()
            })
        })
        .collect();
    assert!(readers.into_iter().all(|r| r.join().unwrap() == 0));
    cache.get("/q", 1, || { cache.invalidate("/q"); Ok(7) }, || 0).unwrap();
    assert_eq!(*cache.get("/q", 1, || Ok(8), || 0).unwrap(), 8);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stale_value_answers_at_once_and_a_cold_key_takes_the_fallback() {
    let clock = Arc::new(AtomicI64::new(0));
    let loads = Arc::new(AtomicUsize::new(0));
    let (now, count) = (clock.clone(), loads.clone());
    let cache = StaleCache::new(StaleOptions {
        load: Arc::new(move |key: &u64| {
            std::thread::sleep(Duration::from_millis(*key));
            let n = count.fetch_add(1, Ordering::SeqCst);
            if *key == 1 && n > 0 { Err("down".into()) } else { Ok(n) }
        }),
        ttl_ms: 10,
        timeout: Duration::from_millis(500),
        first_wait: Duration::from_millis(30),
        fallback: Some(Arc::new(|_| 99)),
        now: Arc::new(move || now.load(Ordering::SeqCst)),
    });
    assert_eq!(cache.get(&1).await.unwrap().value, 0);
    clock.store(20, Ordering::SeqCst);
    let read = cache.get(&1).await.unwrap();
    assert_eq!((read.value, read.stale, read.age_ms), (0, true, Some(20)));
    tokio::time::sleep(Duration::from_millis(100)).await;
    // The failed refresh kept the old value.
    assert_eq!(cache.get(&1).await.unwrap().value, 0);
    let cold = cache.get(&200).await.unwrap();
    assert_eq!((cold.value, cold.stale, cold.age_ms), (99, true, None));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!cache.get(&200).await.unwrap().stale);
    cache.delete(&200);
    assert_eq!(cache.get(&200).await.unwrap().value, 99);
}

#[derive(Default)]
struct Host {
    /// How long a status round takes, in milliseconds.
    round_ms: AtomicU64,
    frames: Mutex<Vec<Value>>,
    refreshed: Mutex<Vec<u64>>,
    generation: AtomicU64,
    /// Questions about what git ignores.
    asked: AtomicUsize,
}

impl ProjectWatchHost for Host {
    fn reaches_protected_app_data(&self, path: &str) -> bool {
        path.ends_with("protected")
    }
    fn invalidate_git_cache(&self, _path: &str) -> u64 {
        self.generation.fetch_add(1, Ordering::SeqCst) + 1
    }
    fn git_ignores(&self, path: &str, changed: &[std::path::PathBuf]) -> bool {
        self.asked.fetch_add(1, Ordering::SeqCst);
        topics_server_files::all_ignored(std::path::Path::new(path), changed)
    }
    fn set_git_status_watcher(&self, _path: &str, _active: bool) {}
    fn refresh_git_status(&self, _path: &str, generation: u64) {
        self.refreshed.lock().unwrap().push(generation);
        std::thread::sleep(Duration::from_millis(self.round_ms.load(Ordering::SeqCst)));
    }
    fn broadcast(&self, frame: Value) {
        self.frames.lock().unwrap().push(frame);
    }
}

#[test]
fn a_change_reaches_the_windows_and_noise_does_not() {
    let dir = scratch("watch");
    std::fs::create_dir_all(dir.join("node_modules")).unwrap();
    let host = Arc::new(Host::default());
    let watchers = ProjectWatchers::new(host.clone(), |_, _| {});
    let root = dir.to_string_lossy().into_owned();
    watchers.watch(&root);
    watchers.watch(&root);
    assert_eq!(watchers.watched_paths(), vec![root.clone()]);
    // macOS may still report the folders created a moment before the watch.
    std::thread::sleep(Duration::from_secs(1));
    host.frames.lock().unwrap().clear();
    host.refreshed.lock().unwrap().clear();
    std::fs::write(dir.join("node_modules/x"), "x").unwrap();
    std::thread::sleep(Duration::from_millis(500));
    assert!(host.frames.lock().unwrap().is_empty());
    std::fs::write(dir.join("a.txt"), "x").unwrap();
    let start = Instant::now();
    // The frame and the status round go out on two threads.
    let both = || !host.frames.lock().unwrap().is_empty() && !host.refreshed.lock().unwrap().is_empty();
    while !both() && start.elapsed() < Duration::from_secs(5) {
        std::thread::sleep(Duration::from_millis(20));
    }
    let frame = host.frames.lock().unwrap()[0].clone();
    assert_eq!(frame["type"], "files:changed");
    assert_eq!(frame["projectPath"], root.as_str());
    assert!(!host.refreshed.lock().unwrap().is_empty());
    watchers.unwatch(&root);
    assert!(watchers.watched_paths().is_empty());
    std::fs::remove_dir_all(dir).unwrap();
}

/// 28/12: a tree that agents were writing in kept one thread computing its status
/// without a pause, a fifth of all the work of the server.
#[test]
fn a_tree_that_never_rests_does_not_keep_its_status_running() {
    let dir = scratch("busy-tree");
    let host = Arc::new(Host::default());
    host.round_ms.store(300, Ordering::SeqCst);
    let watchers = ProjectWatchers::new(host.clone(), |_, _| {});
    let root = dir.to_string_lossy().into_owned();
    watchers.watch(&root);
    let start = Instant::now();
    let mut n = 0;
    // Bursts with a pause after each one, longer than the debounce.
    while start.elapsed() < Duration::from_secs(6) {
        n += 1;
        std::fs::write(dir.join("a.txt"), n.to_string()).unwrap();
        std::thread::sleep(Duration::from_millis(400));
    }
    let rounds = host.refreshed.lock().unwrap().len();
    // A round and its rest are 1.5 seconds.
    assert!((1..=5).contains(&rounds), "{rounds} status rounds of 300 ms in 6 seconds");
    let told = host.frames.lock().unwrap().len();
    assert!(told > rounds, "`files:changed` waits for the status: {told} frames, {rounds} rounds");
    // The last change is not lost to the rest.
    std::fs::write(dir.join("a.txt"), "last").unwrap();
    std::thread::sleep(Duration::from_millis(2_500));
    let (last, seen) = (host.generation.load(Ordering::SeqCst), *host.refreshed.lock().unwrap().last().unwrap());
    assert_eq!(seen, last, "the last change was never looked at");
    watchers.unwatch(&root);
    std::fs::remove_dir_all(dir).unwrap();
}

/// @covers IDLE-06
/// 30/12: the server keeps its database in a folder of its own repository that git
/// ignores. Every write there read the whole repository again, all day.
#[test]
fn what_git_ignores_moves_the_files_and_never_asks_for_a_status() {
    let made = scratch("ignored-tree");
    let dir = std::fs::canonicalize(&made).unwrap();
    assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(&dir).status().unwrap().success());
    std::fs::create_dir_all(dir.join("data")).unwrap();
    std::fs::write(dir.join(".gitignore"), "/data/\n").unwrap();
    std::fs::write(dir.join("a.txt"), "a").unwrap();
    assert!(std::process::Command::new("git").args(["add", "."]).current_dir(&dir).status().unwrap().success());
    let host = Arc::new(Host::default());
    let watchers = ProjectWatchers::new(host.clone(), |_, _| {});
    let root = dir.to_string_lossy().into_owned();
    watchers.watch(&root);
    std::thread::sleep(Duration::from_millis(1_500));
    host.frames.lock().unwrap().clear();
    host.refreshed.lock().unwrap().clear();
    let generation = host.generation.load(Ordering::SeqCst);
    for n in 0..8 {
        std::fs::write(dir.join("data/db-wal"), n.to_string()).unwrap();
        std::thread::sleep(Duration::from_millis(400));
    }
    assert!(!host.frames.lock().unwrap().is_empty(), "the tree of the files still follows");
    assert_eq!(host.refreshed.lock().unwrap().len(), 0, "a status round for files git ignores");
    assert_eq!(host.generation.load(Ordering::SeqCst), generation, "a round under way must not be thrown away");
    std::fs::write(dir.join("a.txt"), "b").unwrap();
    let start = Instant::now();
    while host.refreshed.lock().unwrap().is_empty() && start.elapsed() < Duration::from_secs(5) {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(!host.refreshed.lock().unwrap().is_empty(), "a tracked file moves the status at once");
    // A burst of files git follows: asking for each would read the index two hundred times.
    std::thread::sleep(Duration::from_millis(600));
    let (asked, generation) = (host.asked.load(Ordering::SeqCst), host.generation.load(Ordering::SeqCst));
    for n in 0..200 {
        std::fs::write(dir.join(format!("new-{n}.txt")), "n").unwrap();
    }
    std::thread::sleep(Duration::from_millis(1_000));
    let (asked, moved) = (host.asked.load(Ordering::SeqCst) - asked, host.generation.load(Ordering::SeqCst) - generation);
    assert!(moved >= 200 && asked <= 10, "{asked} questions for {moved} changes");
    watchers.unwatch(&root);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn past_the_cap_the_gone_folder_leaves_first_then_the_oldest() {
    let base = scratch("cap");
    let watchers = ProjectWatchers::new(Arc::new(Host::default()), |_, _| {});
    let folder = |i: usize| {
        let d = base.join(format!("p{i}"));
        std::fs::create_dir_all(&d).unwrap();
        d.to_string_lossy().into_owned()
    };
    for i in 0..MAX_WATCHERS {
        watchers.watch(&folder(i));
    }
    watchers.watch(&folder(0));
    std::fs::remove_dir_all(folder(5)).map(|_| ()).unwrap();
    watchers.watch(&folder(100));
    assert!(!watchers.watched_paths().iter().any(|p| std::path::Path::new(p).ends_with("p5")));
    watchers.watch(&folder(101));
    let paths = watchers.watched_paths();
    assert_eq!(paths.len(), MAX_WATCHERS);
    assert!(!paths.iter().any(|p| std::path::Path::new(p).ends_with("p1")) && paths.iter().any(|p| std::path::Path::new(p).ends_with("p0")));
    watchers.watch(&base.join("protected").to_string_lossy());
    assert_eq!(watchers.watched_paths(), paths);
    watchers.watch(&base.join("missing").to_string_lossy());
    assert!(watchers.last_error().is_some());
    std::fs::remove_dir_all(base).unwrap();
}

/// Git exits 0 and names on stderr the folder it could not open: a precious file may be in there.
#[cfg(unix)]
#[test]
fn a_folder_git_could_not_open_is_not_an_answer_about_ignored_files() {
    use std::os::unix::fs::PermissionsExt;
    let dir = scratch("half-answer");
    let closed = dir.join("closed");
    std::fs::create_dir_all(&closed).unwrap();
    assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(&dir).status().unwrap().success());
    assert_eq!(find_own_ignored_file(&dir, None), OwnIgnored::Found(None));
    std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o000)).unwrap();
    let open = std::fs::read_dir(&closed).is_ok(); // root reads anything
    let answer = find_own_ignored_file(&dir, None);
    std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::remove_dir_all(&dir).unwrap();
    assert!(open || answer == OwnIgnored::Unreadable, "{answer:?}");
}
