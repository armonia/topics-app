//! From a delivery to main on the server without Bun: the real binary, with
//! `git` on repositories of its own and `gh`, `bun` and the model as scripts.
//!
//! One pass of the card reconciler runs right after a start, so a restart stands
//! in for its next beat.
#![cfg(unix)]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_metering::machine::node_token::write_node_token;

mod support;
use support::{Server, WAIT};

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"]).args(args).current_dir(dir).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim_end().to_owned()
}

fn commit(dir: &Path, file: &str, text: &str) {
    std::fs::create_dir_all(dir.join(file).parent().unwrap()).unwrap();
    std::fs::write(dir.join(file), text).unwrap();
    git(dir, &["add", file]);
    git(dir, &["commit", "-qm", file]);
}

fn program(path: &Path, script: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, format!("#!/bin/sh\n{script}\n")).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

/// What GitHub says of the pull request of the card, number 7.
struct Pull {
    base: &'static str,
    mergeable: &'static str,
}

/// A server with one card, `t1`, in progress on `topics/card`.
struct World {
    server: Server,
    repo: PathBuf,
    origin: PathBuf,
    /// The checkout of the card, under the root of the worktrees.
    tree: PathBuf,
}

impl World {
    fn new(name: &str, pull: &Pull) -> Self {
        let mut server = Server::new(name, true);
        let root = server.root.clone();
        let (repo, origin, bin) = (root.join("repo"), root.join("origin.git"), root.join("bin"));
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["config", "user.name", "t"]);
        git(&repo, &["config", "user.email", "t@example.invalid"]);
        commit(&repo, "src/work.ts", "export const one = 1;\n");
        git(&root, &["init", "-q", "--bare", "-b", "main", "origin.git"]);
        // `origin` reads as GitHub; what ssh would run on the far end runs here.
        program(&bin.join("far-end"), &format!("for last; do :; done\nexec ${{last%% *}} '{}'", origin.display()));
        let url = "ssh://git@github.com/o/r.git";
        git(&repo, &["config", "core.sshCommand", bin.join("far-end").to_str().unwrap()]);
        git(&repo, &["config", &format!("url.{url}.insteadOf"), url]);
        git(&repo, &["remote", "add", "origin", url]);
        git(&repo, &["branch", "topics/card"]);
        git(&repo, &["push", "-q", "origin", "main"]);
        let tree = root.join("trees/r/one");
        git(&repo, &["worktree", "add", "-q", tree.to_str().unwrap(), "topics/card"]);
        commit(&tree, "src/work.ts", "export const one = 'the card';\n");

        gh(&bin, &repo, &origin, &root, pull);
        // The probe of the reviewer: green on the delivery, red on the base.
        program(&bin.join("bun"), "echo \"bun $*\" >> \"$(dirname \"$0\")/../bun.log\"\ngrep -q 'the card' src/work.ts && { echo ' 1 pass'; exit 0; }\necho ' 0 pass'; echo '(fail) the case'; exit 1");
        claude(&root);
        server.env = vec![
            ("PATH".into(), format!("{}:{}", bin.display(), std::env::var("PATH").unwrap())),
            ("TOPICS_WORKTREES_DIR".into(), root.join("trees").to_string_lossy().into_owned()),
            // Late enough for the seeding, early enough for a test.
            ("TOPICS_TEST_BOOT_TIMER_MS".into(), "6000".into()),
        ];
        server.start();
        let world = World { server, repo, origin, tree };
        world.seed(&world.tree);
        world
    }

    fn seed(&self, tree: &Path) {
        let path = self.repo.to_string_lossy().into_owned();
        let board = topics_server_usage::projects::project_id_for_path(&path);
        // The lowest disk floor: how full the disk of the runner is must not decide the test.
        self.sql(&format!(
            r#"UPDATE app_settings SET auto_dispatch = 1, worktree_disk_floor_gb = 1;
               INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p1','r','r','{path}','x','x');
               INSERT INTO board_settings (project_id, max_agents, dispatch_auto_merge, review_checks)
                 VALUES ('{board}', 1, 1, '[{{"name":"bar","cmd":"test -f src/work.ts"}}]');
               INSERT INTO worktrees (id, project_id, name, branch_name, mode, abs_path, status, created_at, updated_at)
                 VALUES ('w1','p1','one','topics/card','branch','{}','ready','x','x');
               INSERT INTO topics (id, name, slug, session_key, worktree_id, project_path, created_at, updated_at)
                 VALUES ('abcdef12-topic','t','t','topic:abcdef12','w1','{path}','x','x');
               INSERT INTO tasks (id, project_id, text, description, created_at, updated_at, delivery_branch, status, assigned_topic_id)
                 VALUES ('t1','{board}','A card','Make one say the card.','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','topics/card','in_progress','abcdef12-topic');
               INSERT INTO task_attempts (id, task_id, idx, worktree_id, topic_id, state, created_at) VALUES ('a1','t1',0,'w1','abcdef12-topic','done','x');"#,
            tree.display()
        ));
    }

    fn db(&self) -> Connection {
        let db = Connection::open(self.server.root.join("data/topics.db")).unwrap();
        db.busy_timeout(Duration::from_secs(20)).unwrap();
        db
    }

    fn sql(&self, statements: &str) {
        self.db().execute_batch(&format!("PRAGMA foreign_keys = OFF; {statements}")).unwrap();
    }

    fn one(&self, query: &str) -> Option<String> {
        self.db().query_row(query, [], |r| r.get::<_, Option<String>>(0)).unwrap()
    }

    fn status(&self) -> String {
        self.one("SELECT status FROM tasks WHERE id = 't1'").unwrap()
    }

    fn thread(&self) -> String {
        self.one("SELECT group_concat(author || ': ' || content, char(10)) FROM task_comments WHERE task_id = 't1'").unwrap_or_default()
    }

    fn read(&self, file: &str) -> String {
        std::fs::read_to_string(self.server.root.join(file)).unwrap_or_default()
    }

    /// The agent of the card hands it in, as its tool does.
    fn deliver(&self) {
        let body = json!({ "status": "review", "summary": "src/work.ts changed, one says the card", "legMs": 60_000 });
        self.server.api("PATCH", "/api/sessions/topic%3Aabcdef12/tasks/t1", body);
        assert_eq!(self.status(), "review", "{}", self.said());
        // From here the next start is the reconciler's pass over a delivery.
        self.sql("INSERT INTO reconciler_boards (project_id, mode, updated_at) SELECT project_id, 'on', 0 FROM tasks WHERE id = 't1';");
    }

    /// A person sends the card, in review, to main from its panel. The board has
    /// no bar: what is asked of the land here is what it leaves behind.
    fn land(&self, commit: Option<&str>) {
        self.sql("UPDATE board_settings SET review_checks = NULL, dispatch_auto_merge = 0;");
        self.sql(&format!("UPDATE tasks SET status = 'review', delivery_commit = {} WHERE id = 't1';", commit.map_or("NULL".into(), |c| format!("'{c}'"))));
        let board = self.one("SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
        self.server.api("POST", &format!("/api/boards/{board}/tasks/t1/land"), json!({}));
    }

    fn branch_is_here(&self) -> bool {
        !git(&self.repo, &["branch", "--list", "topics/card"]).is_empty()
    }

    fn on_origin(&self, branch: &str) -> bool {
        !git(&self.origin, &["branch", "--list", branch]).is_empty()
    }

    fn until(&self, what: &str, done: impl Fn(&Self) -> bool) {
        let deadline = Instant::now() + WAIT;
        while !done(self) {
            assert!(Instant::now() < deadline, "{what}\n{}", self.said());
            std::thread::sleep(Duration::from_millis(200));
        }
    }

    /// Everything a red has to show.
    fn said(&self) -> String {
        let actions = self.one("SELECT group_concat(step || ' ' || state || ' ' || COALESCE(note, ''), char(10)) FROM reconciler_actions").unwrap_or_default();
        let decided = self.one("SELECT group_concat(kind || COALESCE(step, '') || ': ' || COALESCE(reason, ''), char(10)) FROM reconciler_cards").unwrap_or_default();
        let reviews = self.one("SELECT group_concat(state || ': ' || COALESCE(reason, ''), char(10)) FROM card_reviews").unwrap_or_default();
        format!("status {}\n--- review\n{reviews}\n--- thread\n{}\n--- actions\n{actions}\n--- decision\n{decided}\n--- gh\n{}\n--- server\n{}", self.status(), self.thread(), self.read("gh.log"), self.server.log())
    }
}

/// GitHub: one pull request on the card's branch, green, merged when asked.
fn gh(bin: &Path, repo: &Path, origin: &Path, root: &Path, pull: &Pull) {
    let script = r#"echo "$*" >> 'ROOT/gh.log'
tip=$(git --git-dir='REPO/.git' rev-parse topics/card)
base=$(git --git-dir='ORIGIN' rev-parse main)
state=OPEN; merge=null
[ -f 'ROOT/merged' ] && { state=MERGED; merge="{\"oid\":\"$(cat 'ROOT/merged')\"}"; }
node="{\"number\":7,\"url\":\"https://github.com/o/r/pull/7\",\"title\":\"A card\",\"body\":\"\",\"isDraft\":false,\"state\":\"$state\",\"mergeable\":\"MERGEABLE\",\"mergeStateStatus\":\"CLEAN\",\"headRefName\":\"topics/card\",\"headRefOid\":\"$tip\",\"baseRefName\":\"BASE\",\"baseRefOid\":\"$base\",\"mergeCommit\":$merge,\"mergeQueueEntry\":null,\"autoMergeRequest\":null,\"timelineItems\":{\"nodes\":[]},\"statusCheckRollup\":[{\"__typename\":\"CheckRun\",\"name\":\"unit\",\"status\":\"COMPLETED\",\"conclusion\":\"SUCCESS\"}]}"
# With `-i` the answer starts with its headers.
case "$*" in 'api -i '*) printf 'HTTP/2.0 200 OK\r\nX-RateLimit-Remaining: 4000\r\n\r\n' ;; esac
case "$*" in
  *graphql*'states:[MERGED]'*) [ $state = MERGED ] || node=''
    echo "{\"data\":{\"repository\":{\"defaultBranchRef\":{\"name\":\"main\"},\"pullRequests\":{\"pageInfo\":{\"hasNextPage\":false},\"nodes\":[$node]}}}}" ;;
  *graphql*pullRequests*) echo "{\"data\":{\"repository\":{\"defaultBranchRef\":{\"name\":\"main\"},\"pullRequests\":{\"nodes\":[$node]}}}}" ;;
  *graphql*mergeQueue*) echo '{"data":{"repository":{"mergeQueue":null}}}' ;;
  'pr list'*'topics/card'*'--state open'*) [ $state = OPEN ] && echo "[$node]" || echo '[]' ;;
  'pr list'*'topics/card'*'--state merged'*) [ $state = MERGED ] && echo "[$node]" || echo '[]' ;;
  'pr list'*'topics/card'*) echo "[$node]" ;;
  'pr list'*'topics/first'*'--state open'*) echo '[{"number":8,"url":"https://github.com/o/r/pull/8"}]' ;;
  'pr list'*) echo '[]' ;;
  'pr create'*) echo 'https://github.com/o/r/pull/7' ;;
  'pr view'*) echo "$node" ;;
  'pr merge'*)
    git --git-dir='ORIGIN' fetch -q 'REPO' topics/card
    export GIT_AUTHOR_NAME=gh GIT_AUTHOR_EMAIL=gh@example.invalid GIT_COMMITTER_NAME=gh GIT_COMMITTER_EMAIL=gh@example.invalid
    merged=$(git --git-dir='ORIGIN' commit-tree "$tip^{tree}" -p "$base" -p "$tip" -m 'Merge pull request #7')
    git --git-dir='ORIGIN' update-ref refs/heads/main "$merged"
    echo "$merged" > 'ROOT/merged' ;;
  *actions/runs*) echo '{"total_count":0,"workflow_runs":[]}' ;;
  *check-runs*) echo '{"total_count":0,"check_runs":[]}' ;;
  'pr edit'*|'pr close'*|'pr comment'*|'pr ready'*|'auth status'*) ;;
  *) echo "no answer for $*" >&2; exit 1 ;;
esac"#;
    let script = script.replace("BASE", pull.base).replace("\\\"MERGEABLE", &format!("\\\"{}", pull.mergeable));
    let at = |path: &Path| path.to_string_lossy().into_owned();
    program(&bin.join("gh"), &script.replace("ROOT", &at(root)).replace("REPO", &at(repo)).replace("ORIGIN", &at(origin)));
}

/// The model. With `-p` it is the reviewer: a probe first, then the verdict it
/// stands on. In a session it is the card's agent, and keeps what it is told.
fn claude(root: &Path) {
    let script = r#"case "$1" in --version|-v) echo "2.1.280-test"; exit 0;; esac
case "$*" in
  *"--input-format stream-json"*)
    for word in "$@"; do case "$before" in --session-id|--resume) session="$word";; esac; before="$word"; done
    while IFS= read -r line; do
      printf '%s\n' "$line" >> 'ROOT/agent.log'
      case "$line" in *'"type":"user"'*) ;; *) continue;; esac
      printf '{"type":"system","subtype":"init","session_id":"%s","model":"test","tools":[]}\n' "$session"
      sleep 20
      printf '{"type":"result","subtype":"success","is_error":false,"session_id":"%s","num_turns":1,"stop_reason":"end_turn","result":"seen","duration_ms":1,"total_cost_usd":0}\n' "$session"
    done
    exit 0 ;;
  *-p*|*--print*) ;;
  *) exit 0 ;;
esac
asked=$(cat)
nonce=$(printf '%s' "$asked" | sed -n 's/.*"nonce":"\([^".]*\)".*/\1/p' | head -1)
echo "asked" >> 'ROOT/reviewer.log'
case "$asked" in
  *"delivery: exit"*) answer="{\"nonce\":\"$nonce\",\"action\":\"verdict\",\"verdict\":\"ok\",\"probe\":1,\"case\":\"one says the card\"}" ;;
  *) answer="{\"nonce\":\"$nonce\",\"action\":\"probe\",\"dir\":\"src\",\"content\":\"test\"}" ;;
esac
printf '{"type":"result","is_error":false,"result":"%s"}\n' "$(printf '%s' "$answer" | sed 's/"/\\"/g')"
"#;
    program(&root.join("home/.local/bin/claude"), &script.replace("ROOT", &root.to_string_lossy()));
}

#[test]
fn a_delivered_card_is_reviewed_and_merged_with_nobody_asking() {
    let mut world = World::new("lands", &Pull { base: "main", mergeable: "MERGEABLE" });
    world.deliver();
    world.server.restart("-TERM");
    world.until("the card never reached main", |w| w.status() == "done");
    let main = git(&world.origin, &["show", "main:src/work.ts"]);
    assert!(main.contains("the card"), "{}", world.said());
    assert!(world.read("gh.log").contains("pr merge 7"), "{}", world.said());
    assert!(world.thread().contains("Mergiato su main"), "{}", world.said()); // allow-italian: the note of the land
    assert!(!world.read("reviewer.log").is_empty(), "nobody reviewed it\n{}", world.said());
    world.until("the worktree of the landed card stayed", |w| !w.tree.exists() && !w.branch_is_here());
}

/// Bun: `settleNothing` of `tasks-land-nothing.ts`.
#[test]
fn a_card_whose_branch_carries_nothing_closes_when_a_person_lands_it() {
    let world = World::new("empty", &Pull { base: "main", mergeable: "MERGEABLE" });
    git(&world.tree, &["reset", "-q", "--hard", "main"]);
    world.land(None);
    world.until("the card stayed open", |w| w.status() == "done");
    assert!(world.thread().contains("la card si chiude senza land"), "{}", world.said()); // allow-italian: the note of the land
}

/// Bun: `reapAfterLand` and `sweepRemoteDelivery` of `tasks-reap.ts`. The card
/// delivered on two branches: only the second one lands.
#[test]
fn a_landed_card_leaves_no_worktree_and_no_branch_on_origin() {
    let world = World::new("cleaned", &Pull { base: "main", mergeable: "MERGEABLE" });
    git(&world.repo, &["push", "-q", "origin", "topics/card", "main:topics/first", "main:topics/of-another"]);
    let commit = git(&world.tree, &["rev-parse", "HEAD"]);
    world.sql(
        "INSERT INTO task_attempts (id, task_id, idx, branch, state, created_at) VALUES ('a0','t1',-1,'topics/first','done','x'), ('a2','t1',-2,'topics/of-another','done','x');
         INSERT INTO tasks (id, project_id, text, created_at, updated_at, prior_branch, status) SELECT 't2', project_id, 'Next', 'x', 'x', 'topics/of-another', 'review' FROM tasks WHERE id = 't1';",
    );
    world.land(Some(&commit));
    world.until("the card never reached main", |w| w.status() == "done");
    world.until("the worktree of the landed card stayed", |w| !w.tree.exists() && !w.branch_is_here());
    world.until("the first branch stayed on origin", |w| !w.on_origin("topics/first"));
    world.until("nobody said what was cleaned", |w| w.thread().contains("Pulizia su GitHub")); // allow-italian: the receipt on the card
    assert!(world.read("gh.log").contains("pr close 8"), "{}", world.said());
    assert!(world.thread().contains("Worktree e branch del task ripuliti"), "{}", world.said()); // allow-italian: the note of the cleanup
    assert!(world.on_origin("topics/of-another"), "an open card starts from it\n{}", world.said());
    assert!(world.on_origin("main"));
}

#[test]
fn a_landed_card_keeps_a_worktree_with_unsaved_work() {
    let world = World::new("unsaved", &Pull { base: "main", mergeable: "MERGEABLE" });
    let commit = git(&world.tree, &["rev-parse", "HEAD"]);
    std::fs::write(world.tree.join("notes.txt"), "not committed\n").unwrap();
    world.land(Some(&commit));
    world.until("nobody said why the worktree stays", |w| w.thread().contains("Worktree NON ripulito")); // allow-italian: the note of the cleanup
    assert_eq!(std::fs::read_to_string(world.tree.join("notes.txt")).unwrap(), "not committed\n");
    assert!(world.branch_is_here());
}

/// Bun: `onProjectResumed`. The person's hold keeps the pause shut and the beat of
/// the dispatcher is held, so only the resume can start the card.
#[test]
fn a_waiting_card_starts_when_its_project_is_resumed() {
    let world = World::new("resumed", &Pull { base: "main", mergeable: "MERGEABLE" });
    world.server.api("POST", "/api/test/dispatch-hold", json!({ "ms": 600_000 }));
    let board = world.one("SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
    world.sql(&format!(
        "UPDATE tasks SET status = 'done' WHERE id = 't1';
         INSERT INTO project_quota (project_id, paused_at, hold_until, updated_at) VALUES ('{board}', '2026-01-01T00:00:00.000Z', 9999999999999, 'x');
         INSERT INTO tasks (id, project_id, text, description, created_at, updated_at, status) VALUES ('t2','{board}','Waiting','Do it.','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','todo');"
    ));
    // No model is signed in here, so the launch ends in an error on the card: it was taken up all the same.
    let taken = |w: &World| w.one("SELECT dispatch_error FROM tasks WHERE id = 't2'").is_some();
    // Past the first beats, and past the look at the board right after the start.
    std::thread::sleep(Duration::from_secs(12));
    assert!(!taken(&world), "started while paused\n{}", world.said());
    world.server.api("POST", &format!("/api/projects/{board}/quota/continue"), json!({}));
    let asked = Instant::now();
    world.until("the resume started nothing", taken);
    assert!(asked.elapsed() < Duration::from_secs(8), "{:?}: a beat and not the resume", asked.elapsed());
}

/// Bun: `card-memory-peaks.ts`. What Bun measured before the switch prices the next card.
#[test]
fn the_measured_weight_of_the_cards_outlives_a_restart() {
    let mut world = World::new("weight", &Pull { base: "main", mergeable: "MERGEABLE" });
    let price = |w: &World| w.server.api("GET", "/api/system/dispatch-capacity", Value::Null);
    let listed = price(&world);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
    let peaks: Vec<Value> = (0..3).map(|i| json!({ "taskId": format!("c{i}"), "gb": 6, "at": now })).collect();
    std::fs::write(world.server.root.join("app/card-memory-peaks.json"), Value::from(peaks).to_string()).unwrap();
    world.server.restart("-TERM");
    let measured = price(&world);
    assert_eq!((listed["agentCostMemGB"].as_f64(), measured["agentCostMemGB"].as_f64()), (Some(4.0), Some(6.0)));
}

#[test]
fn a_card_in_conflict_goes_back_to_its_agent_with_the_reason() {
    let mut world = World::new("conflict", &Pull { base: "main", mergeable: "MERGEABLE" });
    world.deliver();
    // Main moves under the delivery, on the same line.
    commit(&world.repo, "src/work.ts", "export const one = 'somebody else';\n");
    git(&world.repo, &["push", "-q", "origin", "main"]);
    let main = git(&world.origin, &["rev-parse", "main"]);
    gh(&world.server.root.join("bin"), &world.repo, &world.origin, &world.server.root, &Pull { base: "main", mergeable: "CONFLICTING" });
    world.server.restart("-TERM");
    world.until("the agent was never told", |w| w.read("agent.log").contains("git rebase origin/main"));
    assert_eq!(world.status(), "in_progress", "{}", world.said());
    let told = world.read("agent.log");
    assert!(told.contains("in conflitto con main") && told.contains("src/work.ts"), "{told}"); // allow-italian: what the agent reads
    assert!(world.thread().contains("in conflitto con main"), "{}", world.said()); // allow-italian: what the card says
    assert_eq!(git(&world.origin, &["rev-parse", "main"]), main);
}

#[test]
fn a_card_whose_pull_request_is_on_another_base_stays_out_with_the_reason() {
    let mut world = World::new("base", &Pull { base: "topics/rust-port", mergeable: "MERGEABLE" });
    let main = git(&world.origin, &["rev-parse", "main"]);
    world.deliver();
    world.server.restart("-TERM");
    world.until("the card never said why", |w| w.thread().contains("ha come base 'topics/rust-port'")); // allow-italian: the reason on the card
    assert_eq!(world.status(), "review", "{}", world.said());
    assert_eq!(git(&world.origin, &["rev-parse", "main"]), main);
    assert!(!world.read("gh.log").contains("pr merge"), "{}", world.said());
}

/// A paired computer: it takes every run it is given and keeps what it was asked.
fn node() -> (u16, Arc<Mutex<Vec<(String, Value)>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let asked = Arc::new(Mutex::new(Vec::new()));
    let seen = asked.clone();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let (mut first, mut length) = (String::new(), 0);
            let _ = reader.read_line(&mut first);
            loop {
                let mut header = String::new();
                if reader.read_line(&mut header).unwrap_or(0) == 0 || header.trim().is_empty() {
                    break;
                }
                if let Some(value) = header.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap_or(0);
                }
            }
            let mut body = vec![0; length];
            let _ = reader.read_exact(&mut body);
            let line = first.split(" HTTP").next().unwrap_or("").to_string();
            let answer = match line.as_str() {
                "POST /api/nodes/runs" => json!({ "runId": "run-1" }),
                l if l.starts_with("GET /api/nodes/runs/") => json!({ "status": "in_progress", "comments": [] }),
                _ => json!({ "providers": [{ "name": "topics", "status": "ready", "models": ["claude-haiku-5-5"] }] }),
            }
            .to_string();
            seen.lock().unwrap().push((line, serde_json::from_slice(&body).unwrap_or(Value::Null)));
            let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{answer}", answer.len());
        }
    });
    (port, asked)
}

#[test]
fn a_sub_agent_starts_on_a_paired_computer() {
    let world = World::new("child", &Pull { base: "main", mergeable: "MERGEABLE" });
    let (port, asked) = node();
    // Neither under the temp folder nor in the checkout of the server, where `target` is: a child
    // that works in one of those never leaves this machine.
    let work = Path::new("/var/tmp").join(format!("rr-child-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&work);
    git(&world.server.root, &["clone", "-q", world.origin.to_str().unwrap(), work.to_str().unwrap()]);
    write_node_token(&world.server.root.join("data").to_string_lossy(), "pc", "tttttttttttttttttttttttttttttttt").unwrap();
    world.sql(&format!(
        "INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, status, last_heartbeat_at, last_seen_at, created_at, updated_at, base_url, slots)
           VALUES ('pc','pc','pc','x','linux','1','online', 9999999999, 1, 1, 1, 'http://127.0.0.1:{port}', 1);
         INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('parent','p','p','topic:parent','x','x');"
    ));
    let state: Value = serde_json::from_str(&world.read("topics/daemon-state.json")).unwrap();
    let door = format!("X-Daemon-Token: {}\r\n", state["token"].as_str().unwrap());
    let body = json!({ "prompt": "refactor src/work.ts", "name": "far", "cwd": work.to_string_lossy() });
    let mut said = String::new();
    world.server.open_with("POST", "/api/sessions/topic%3Aparent/agents/spawn", &door, &body).read_to_string(&mut said).unwrap();

    let runs: Vec<Value> = asked.lock().unwrap().iter().filter(|(line, _)| line == "POST /api/nodes/runs").map(|(_, body)| body.clone()).collect();
    let _ = std::fs::remove_dir_all(&work);
    assert_eq!(runs.len(), 1, "{said}\n{}", world.server.log());
    assert!(runs[0].to_string().contains("refactor src/work.ts"), "{}", runs[0]);
    assert!(said.starts_with("HTTP/1.1 200") && said.contains("agentId"), "{said}");
    assert_eq!(world.one("SELECT group_concat(name || ' ' || state) FROM subagents WHERE parent_session_key = 'topic:parent'").as_deref(), Some("far running"));
}
