use super::*;
use crate::testing::LocalRunner;

struct Preview {
    repo: PathBuf,
    lending: WorktreeLending,
    prepare: Box<dyn Fn(&Preview, &Path, &Abort) -> Result<(), String> + Send + Sync>,
    floor: Mutex<Vec<&'static str>>,
    ui: bool,
    trace: Mutex<Vec<String>>,
}

impl Preview {
    fn say(&self, line: impl Into<String>) {
        self.trace.lock().unwrap().push(line.into());
    }
}

fn git(cwd: &Path, args: &[&str]) -> String {
    let mut argv = vec!["-c", "user.name=t", "-c", "user.email=t@t"];
    argv.extend(args);
    let out = LocalRunner.git(&cwd.to_string_lossy(), &argv, Duration::from_secs(30));
    assert_eq!(out.code, 0, "{args:?}: {}", out.stderr);
    out.stdout.trim().into()
}

impl ProofPorts for Preview {
    fn repo_path(&self, _: &str) -> Option<String> {
        Some(self.repo.to_string_lossy().into())
    }
    fn floor_block(&self) -> Option<String> {
        self.say("floor");
        let mut floor = self.floor.lock().unwrap();
        if floor.is_empty() {
            None
        } else {
            Some(floor.remove(0).into())
        }
    }
    fn touches_ui(&self, _: &str, _: &str, _: &str) -> bool {
        self.ui
    }
    fn prepare(&self, task_id: &str, abort: &Abort) -> Result<(), String> {
        self.say("prepare");
        let path = self
            .lending
            .resolve(task_id, None)
            .ok_or("nothing lent")?
            .abs_path;
        (self.prepare)(self, &path, abort)
    }
    fn abort_settled(&self, abort: &Abort) -> Result<(), String> {
        assert!(abort.is_aborted());
        self.say("settled");
        Ok(())
    }
    fn stop_preview(&self, _: &str) -> Result<(), String> {
        self.say("stop");
        Ok(())
    }
    fn close_card(&self, _: &str) -> Result<(), String> {
        self.say("close");
        Ok(())
    }
    fn note(&self, _: &str, text: &str) {
        self.say(format!("note {text}"));
    }
    fn log(&self, line: &str, error: &str) {
        self.say(format!("log {line} {error}"));
    }
    fn discard(&self, repo: &str, path: &Path) -> Result<(), String> {
        self.say("discard");
        assert!(
            !path.join("node_modules").exists(),
            "a link was still there"
        );
        LocalRunner.git(
            repo,
            &["worktree", "remove", "--force", &path.to_string_lossy()],
            Duration::from_secs(30),
        );
        Ok(())
    }
}

struct Lab {
    ports: Arc<Preview>,
    prover: NodeProver,
    root: PathBuf,
    delivered: String,
}

type Prepare = fn(&Preview, &Path, &Abort) -> Result<(), String>;

fn write_proof(_: &Preview, path: &Path, _: &Abort) -> Result<(), String> {
    assert!(path.join("node_modules/dep.txt").exists());
    std::fs::write(path.join("proof.json"), "{}").unwrap();
    git(path, &["add", "proof.json"]);
    git(path, &["commit", "-qm", "proof"]);
    Ok(())
}

fn lab(name: &str, prepare: Prepare, change: impl FnOnce(&mut Preview)) -> Lab {
    let root = std::env::temp_dir().join(format!("node-proof-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let repo = root.join("repo");
    std::fs::create_dir_all(repo.join("node_modules")).unwrap();
    std::fs::write(repo.join("node_modules/dep.txt"), "dep").unwrap();
    std::fs::write(repo.join(".gitignore"), "node_modules\n").unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "base"]);
    git(&repo, &["branch", "topics/card"]);
    let delivered = git(&repo, &["rev-parse", "HEAD"]);
    let lending = WorktreeLending::default();
    let mut ports = Preview {
        repo,
        lending: lending.clone(),
        prepare: Box::new(prepare),
        floor: Mutex::default(),
        ui: true,
        trace: Mutex::default(),
    };
    change(&mut ports);
    let ports = Arc::new(ports);
    let limits = ProofLimits {
        prove: Duration::from_secs(20),
        floor_wait: Duration::from_millis(2),
        floor_poll: Duration::from_millis(1),
    };
    let prover = NodeProver::new(
        ports.clone(),
        Arc::new(LocalRunner),
        lending,
        root.join("scratch"),
        limits,
    );
    Lab {
        ports,
        prover,
        root,
        delivered,
    }
}

impl Lab {
    fn prove(&self) -> (Option<String>, Vec<String>) {
        let tip = self.prover.prove(ProofRequest {
            task_id: "0123456789",
            project_id: "p",
            branch: "topics/card",
        });
        (tip, self.ports.trace.lock().unwrap().clone())
    }
    fn tip(&self) -> String {
        git(&self.ports.repo, &["rev-parse", "topics/card"])
    }
    fn scratch(&self) -> usize {
        std::fs::read_dir(self.root.join("scratch"))
            .map(|d| d.count())
            .unwrap_or(0)
    }
}

impl Drop for Lab {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

#[test]
fn the_proof_is_committed_on_the_branch_and_everything_borrowed_goes_back() {
    let lab = lab("commit", write_proof, |_| ());
    let (tip, trace) = lab.prove();
    assert_eq!(tip, Some(lab.tip()));
    assert_ne!(lab.tip(), lab.delivered);
    assert_eq!(trace, ["floor", "prepare", "stop", "close", "discard"]);
    assert!(lab.ports.repo.join("node_modules/dep.txt").exists());
    assert_eq!(
        (lab.scratch(), lab.ports.lending.resolve("0123456789", None)),
        (0, None)
    );
}

#[test]
fn nothing_to_prove_and_no_dependencies_start_nothing() {
    let plain = lab("plain", write_proof, |p| p.ui = false);
    assert_eq!(plain.prove(), (None, vec![]));
    let bare = lab("bare", write_proof, |p| {
        std::fs::remove_dir_all(p.repo.join("node_modules")).unwrap()
    });
    let (tip, trace) = bare.prove();
    assert_eq!((tip, trace.len()), (None, 1));
    assert!(trace[0].contains("(node_modules)"));
}

#[test]
fn a_closed_floor_starts_no_server_and_one_that_opens_lets_the_proof_through() {
    let closed = lab("closed", write_proof, |p| {
        p.floor = Mutex::new(vec!["Low memory."; 9])
    });
    let (tip, trace) = closed.prove();
    assert_eq!(tip, None);
    assert!(!trace.contains(&"prepare".to_string()) && closed.scratch() == 0);
    assert!(trace.last().unwrap().contains("Low memory."));
    let opens = lab("opens", write_proof, |p| {
        p.floor = Mutex::new(vec!["Low memory."])
    });
    assert!(opens.prove().0.is_some());
}

#[test]
fn a_branch_that_moved_is_not_overwritten() {
    let lab = lab(
        "moved",
        |p, path, abort| {
            write_proof(p, path, abort)?;
            let other = git(
                &p.repo,
                &["commit-tree", "main^{tree}", "-p", "main", "-m", "newer"],
            );
            git(&p.repo, &["update-ref", "refs/heads/topics/card", &other]);
            Ok(())
        },
        |_| (),
    );
    let (tip, trace) = lab.prove();
    assert_eq!(tip, None);
    assert_eq!(
        git(
            &lab.ports.repo,
            &["log", "-1", "--format=%s", "topics/card"]
        ),
        "newer"
    );
    assert!(trace.iter().any(|l| l.contains("non la sovrascrivo"))); // allow-italian: the note under test
}

#[test]
fn a_failed_preparation_removes_the_checkout_and_says_why() {
    let lab = lab("failed", |_, _, _| Err("no browser".into()), |_| ());
    let (tip, trace) = lab.prove();
    assert_eq!(tip, None);
    assert!(trace.contains(&format!("note {NODE_PROOF_NOTE_PREFIX} no browser.")));
    assert_eq!((lab.scratch(), lab.tip()), (0, lab.delivered.clone()));
}

#[test]
fn a_preparation_past_its_deadline_is_dead_before_its_checkout_goes() {
    let mut lab = lab(
        "late",
        |_, _, abort| {
            while !abort.is_aborted() {
                std::thread::sleep(Duration::from_millis(1));
            }
            Ok(())
        },
        |_| (),
    );
    lab.prover.limits.prove = Duration::from_millis(30);
    let (tip, trace) = lab.prove();
    assert_eq!(tip, None);
    let at = |what: &str| trace.iter().position(|l| l == what).unwrap();
    assert!(at("settled") < at("discard"));
    assert_eq!(lab.scratch(), 0);
}

#[test]
fn two_deliveries_are_proven_one_after_the_other() {
    let lab = lab(
        "two",
        |p, _, _| {
            std::thread::sleep(Duration::from_millis(20));
            p.say("prepared");
            Ok(())
        },
        |_| (),
    );
    std::thread::scope(|s| {
        for _ in 0..2 {
            s.spawn(|| lab.prove());
        }
    });
    let trace = lab.ports.trace.lock().unwrap().clone();
    let one = ["floor", "prepare", "prepared", "stop", "close", "discard"];
    assert_eq!(trace, [one, one].concat());
}

#[test]
fn an_older_loan_does_not_end_a_newer_one() {
    let lending = WorktreeLending::default();
    let worktree = |id: &str| PreviewWorktree {
        id: id.into(),
        abs_path: "/x".into(),
        branch_name: "b".into(),
        project_id: "p".into(),
    };
    let first = lending.lend("t", worktree("1"));
    let second = lending.lend("t", worktree("2"));
    drop(first);
    assert_eq!(lending.resolve("t", None).map(|w| w.id), Some("2".into()));
    assert_eq!(
        lending.resolve("t", Some(worktree("own"))).map(|w| w.id),
        Some("own".into())
    );
    drop(second);
    assert_eq!(lending.resolve("t", None), None);
}
