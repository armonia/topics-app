"""Bench for the permanent-node drain: fake DB (slot_busy) and fake ssh. Run: python3 deploy/cloud-node/test_node_pool.py

@covers WORKTREE-STD-12 (BundleNeverStays)
"""
import base64, importlib.machinery, importlib.util, json, os, re, shutil, subprocess, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
os.environ["NODE_POOL_LOG"] = "/tmp/node-pool-test.log"
loader = importlib.machinery.SourceFileLoader("node_pool", os.path.join(HERE, "node-pool"))
np = importlib.util.module_from_spec(importlib.util.spec_from_loader("node_pool", loader))
loader.exec_module(np)
# Other benches swap module functions and keep them: the uplink bench starts from the real ones
PRISTINE = dict(vars(np))


class R:
    def __init__(self, rc, out="", err=""): self.returncode, self.stdout, self.stderr = rc, out, err


class Realign(unittest.TestCase):
    """The node never loses slots to a realign: it restarts at zero turns, or at once when lossless."""
    def setUp(self):
        self.busy, self.lossless, self.ssh_rc, self.cmds, self.patches = 1, False, 0, [], []
        np.slot_busy = lambda m, running_only=False: self.busy
        def fake_ssh(ip, cmd, timeout=120, inp=None):
            self.cmds.append(cmd)
            if "healthz" in cmd:
                return R(0, '{"losslessRestart":%s}' % ("true" if self.lossless else "false"))
            if "merge-base --is-ancestor" in cmd:
                return R(0)   # the Mac commit is on origin/main
            if "git checkout -q" in cmd and "git checkout -q -B main " not in cmd:
                # the node's production checkout stays on main: the post-checkout guard refuses a detached
                # HEAD (10/12), and an escape past it leaves start-prod on its isolated fallback (13/12)
                return R(1, "", "REFUSED: /home/topics/topics-app is the production checkout of Topics and stays on main.")
            return R(self.ssh_rc)
        np.ssh = fake_ssh
        np.mac = lambda method, path, body=None, timeout=30: self.patches.append(body["slots"])
        self.sl = {"machine_id": "m1", "aligned": "old", "slots": 4}

    def run_at(self, t, c="new"):
        np.align_permanent(self.sl, "1.2.3.4", "1", c, 0, now=t)

    def restarts(self): return [c for c in self.cmds if "systemctl restart" in c]

    def test_busy_and_not_lossless_waits_without_touching_slots(self):
        for i in range(5):
            self.run_at(1000 + i * 3600)   # 4 h behind, under the cap
        self.assertEqual(self.patches, [])
        self.assertEqual(self.restarts(), [])

    def test_free_node_realigns(self):
        self.busy = 0
        self.run_at(1000)
        self.assertEqual(len(self.restarts()), 1)
        self.assertEqual(self.sl["aligned"], "new")
        self.assertEqual(self.patches, [0, np.PERMANENT_SLOTS_IDLE], "closed for the realign, open again after the restart")

    def test_lossless_restarts_with_turns_in_flight(self):
        self.lossless = True
        self.changes("native/server-app/src/lib.rs")
        self.run_at(1000)
        self.assertEqual(len(self.restarts()), 1)
        self.assertEqual(self.patches, [])

    def changes(self, *files):
        real = np.changed_files
        self.addCleanup(setattr, np, "changed_files", real)
        np.changed_files = lambda aligned, target: list(files)

    def test_a_version_that_rebuilds_the_turn_host_waits_for_the_turns(self):
        """LOSSLESS-09: the build keeps the server down past the 90 s the broker waits, and its turns end with it."""
        self.lossless = True
        self.changes("native/server-app/src/lib.rs", "native/turn-host/src/main.rs")
        self.run_at(1000)
        self.assertEqual(self.restarts(), [])
        self.busy = 0
        self.run_at(1060)
        self.assertEqual(len(self.restarts()), 1)

    def test_failed_realign_marks_failed_and_does_not_retry(self):
        self.busy, self.ssh_rc = 0, 1
        self.run_at(1000)
        self.assertEqual(self.sl["align_failed"], "new")
        n = len(self.cmds)
        self.run_at(1060)
        self.assertEqual(len(self.cmds), n, "no retry on the same commit")

    def test_old_drain_state_gives_the_slots_back(self):
        self.sl.update({"draining": True, "slots": 0})
        self.run_at(1000)
        self.assertEqual(len(self.patches), 1)
        self.assertGreater(self.patches[0], 0)
        self.assertFalse(self.sl["draining"])

    def test_a_later_success_clears_an_old_failure(self):
        self.sl["align_failed"] = "older"
        self.busy = 0
        self.run_at(1000)
        self.assertEqual(self.sl["aligned"], "new")
        self.assertNotIn("align_failed", self.sl)

    def test_already_aligned_forgets_the_failure_of_an_older_commit(self):
        self.sl.update({"aligned": "new", "align_failed": "older"})
        self.run_at(1000)
        self.assertNotIn("align_failed", self.sl)

    def test_continuous_queue_non_lossless_realigns_within_the_cap(self):
        """43 cards queued, 2 slots that never free together, main moving: new cards stop after the cap."""
        self.sl["slots"] = 2
        self.busy = 2
        realigned_at = None
        for i in range(0, 60):
            t = 1000 + i * 1800
            if t - 1000 >= np.BEHIND_S + 4 * 3600 and self.busy == 2:
                self.busy = 1   # a card ends
            if t - 1000 >= np.BEHIND_S + 6 * 3600:
                self.busy = 0
            self.run_at(t, c=f"c{i}")
            if self.restarts() and realigned_at is None:
                realigned_at = t - 1000
        self.assertIsNotNone(realigned_at, "never realigned")
        self.assertLessEqual(realigned_at, np.BEHIND_S + 7 * 3600)
        self.assertZeroOnlyInsideARealign()
        self.assertIn(1, self.patches)

    def assertZeroOnlyInsideARealign(self):
        """Seats at 0 exist only while a restart that is not lossless is prepared: each 0 is followed by the seats back."""
        for i, n in enumerate(self.patches):
            if n == 0:
                self.assertLess(i + 1, len(self.patches), "the lap ended with the node closed")
                self.assertGreater(self.patches[i + 1], 0)
        self.assertNotEqual(self.patches[-1], 0)

    def test_main_moves_every_30_min_and_a_4h_card_never_zeroes_the_node(self):
        """Bar case: slots stay up through 8 h of a moving main and a card that runs 4 h."""
        zero_since, worst = None, 0
        for i in range(16):
            t = 1000 + i * 1800
            self.busy = 1 if i < 8 else 0   # the card ends after 4 h
            self.run_at(t, c=f"c{i}")
            zeroed = bool(self.patches) and self.patches[-1] == 0
            if zeroed:
                zero_since = zero_since or t
                worst = max(worst, t - zero_since)
            else:
                zero_since = None
        self.assertEqual(worst, 0)
        self.assertZeroOnlyInsideARealign()


class RealignOnlyWhenNodeCodeChanged(unittest.TestCase):
    """The node restarts for a commit that changes what it runs, and at most once per REALIGN_MIN_S:
    16 restarts in 12.5 h (one per main commit) cost 8-10 s of outage each and cut a card at 09:14 on 18/12."""

    HOUR = 3600

    def setUp(self):
        self.saved = {k: getattr(np, k) for k in ("ssh", "mac", "slot_busy", "log", "changed_files")}
        self.addCleanup(lambda: [setattr(np, k, v) for k, v in self.saved.items()])
        self.cmds, self.changed = [], ["server-rs/src/main.rs"]
        def fake_ssh(ip, cmd, timeout=120, inp=None):
            self.cmds.append(cmd)
            if "healthz" in cmd:
                return R(0, '{"losslessRestart":true}')
            return R(0)
        np.ssh, np.slot_busy, np.log = fake_ssh, (lambda m, running_only=False: 0), (lambda m: None)
        np.mac = lambda method, path, body=None, timeout=30: None
        np.changed_files = lambda aligned, target: self.changed
        self.sl = {"machine_id": "m1", "aligned": "old", "aligned_at": 1000, "slots": 3}

    def run_at(self, t, c="new"):
        np.align_permanent(self.sl, "1.2.3.4", "1", c, 0, now=t)

    def restarts(self): return [c for c in self.cmds if "systemctl restart" in c]

    def test_a_commit_that_only_touches_client_or_docs_never_realigns(self):
        self.changed = ["client/src/App.tsx", "docs/notes.md", "openspec/changes/x/tasks.md", ".github/workflows/ci.yml"]
        self.run_at(1000 + 10 * self.HOUR)
        self.assertEqual(self.restarts(), [])
        self.assertEqual(self.sl["aligned"], "old", "the node did not move: the next lap diffs from its commit again")
        self.assertEqual(self.sl["realign_deferred"], {"commit": "new", "why": "no-node-code"})
        self.assertNotIn("behind_since", self.sl, "a deferred commit does not start the clock «behind»")

    def test_tests_and_fixtures_inside_the_node_paths_do_not_count(self):
        self.changed = ["scripts/x.test.ts", "runtime/fixtures/a.json", "docs/types.md", "README.md"]
        self.run_at(1000 + 10 * self.HOUR)
        self.assertEqual(self.restarts(), [])

    def test_a_server_commit_after_the_interval_realigns(self):
        self.run_at(1000 + 2 * self.HOUR)
        self.assertEqual(len(self.restarts()), 1)
        self.assertEqual(self.sl["aligned"], "new")
        self.assertEqual(self.sl["aligned_at"], 1000 + 2 * self.HOUR)
        self.assertNotIn("realign_deferred", self.sl)

    def test_a_server_commit_inside_the_interval_is_deferred_and_picked_up_later(self):
        self.run_at(1000 + 119 * 60)
        self.assertEqual(self.restarts(), [])
        self.assertEqual(self.sl["realign_deferred"]["why"], "min-interval")
        self.run_at(1000 + 121 * 60, c="newer")   # main moved meanwhile: the node jumps to the latest
        self.assertEqual(len(self.restarts()), 1)
        self.assertEqual(self.sl["aligned"], "newer")

    def test_a_commit_deferred_for_code_is_picked_up_with_the_next_one_that_changes_code(self):
        self.changed = ["docs/a.md"]
        self.run_at(1000 + 5 * self.HOUR, c="docs-only")
        self.assertEqual(self.restarts(), [])
        self.changed = ["docs/a.md", "package.json"]   # the diff is from the aligned commit: it sees both
        self.run_at(1000 + 5 * self.HOUR + 60, c="deps")
        self.assertEqual(len(self.restarts()), 1)

    def test_git_that_cannot_say_realigns(self):
        self.changed = None
        self.run_at(1000 + 10)   # inside the interval but no verdict on the paths: only the interval holds it
        self.assertEqual(self.restarts(), [])
        self.run_at(1000 + 3 * self.HOUR)
        self.assertEqual(len(self.restarts()), 1)

    def test_a_node_with_no_realign_time_recorded_realigns(self):
        del self.sl["aligned_at"]
        self.run_at(1010)
        self.assertEqual(len(self.restarts()), 1)

    def test_prose_inside_the_node_paths_counts_because_the_server_reads_it(self):
        """runtime/agents/base/SOUL.md is read at runtime (native/server-agents, the persona): ignoring every .md would miss it."""
        self.changed = ["runtime/agents/base/SOUL.md"]
        self.run_at(1000 + 3 * self.HOUR)
        self.assertEqual(len(self.restarts()), 1)

    def test_a_migration_realigns_inside_the_interval(self):
        self.changed = ["runtime/db/migrations/20261218000000-x.sql"]
        self.run_at(1000 + 60)
        self.assertEqual(len(self.restarts()), 1)
        self.assertEqual(self.sl["aligned"], "new")

    def test_other_server_code_inside_the_interval_still_waits(self):
        self.changed = ["server-rs/src/main.rs", "native/server-db/src/lib.rs"]
        self.run_at(1000 + 60)
        self.assertEqual(self.restarts(), [])

    def with_head(self, out):
        base_ssh = np.ssh
        np.ssh = lambda ip, cmd, timeout=120, inp=None: out if "rev-parse HEAD" in cmd else base_ssh(ip, cmd, timeout, inp)
        self.addCleanup(setattr, np, "ssh", base_ssh)

    def test_the_diff_base_is_the_saved_aligned_commit_even_when_the_node_head_reads_otherwise(self):
        seen = []
        np.changed_files = lambda aligned, target: seen.append(aligned) or self.changed
        self.sl["checkout_head"] = "abc1234def"   # a realign of ours is under way: HEAD is ahead of the server
        self.with_head(R(0, "abc1234def\n"))
        self.run_at(1000 + 3 * self.HOUR)
        self.assertEqual(seen[0], "old")

    def test_a_head_that_is_not_ours_means_a_hand_move_and_realigns_inside_the_interval(self):
        self.changed = ["docs/a.md"]
        self.with_head(R(0, "abc1234def\n"))
        self.run_at(1000 + 60)
        self.assertEqual(len(self.restarts()), 1)

    def test_a_head_that_cannot_be_read_falls_back_to_the_saved_commit(self):
        for out in (R(255, "", "ssh down"), R(0, "not a sha")):
            seen = []
            np.changed_files = lambda aligned, target: seen.append(aligned) or self.changed
            self.with_head(out)
            self.sl = {"machine_id": "m1", "aligned": "old", "aligned_at": 1000, "slots": 3}
            self.run_at(1000 + 3 * self.HOUR)
            self.assertEqual(seen[0], "old")

    def test_a_hung_head_read_does_not_stop_the_lap(self):
        def hang(ip, cmd, timeout=120, inp=None):
            self.cmds.append(cmd)
            if "rev-parse HEAD" in cmd:
                self.assertEqual(timeout, np.NODE_HEAD_TIMEOUT_S)
                raise subprocess.TimeoutExpired(cmd, timeout)
            return R(0, '{"losslessRestart":true}') if "healthz" in cmd else R(0)
        np.ssh = hang
        self.run_at(1000 + 3 * self.HOUR)
        self.assertEqual(len(self.restarts()), 1)

    def test_the_checkout_commit_is_on_disk_before_head_moves_and_gone_after_the_restart(self):
        seen = []
        base_ssh = np.ssh
        def watch(ip, cmd, timeout=120, inp=None):
            if "checkout -q -B main" in cmd:
                seen.append(self.sl.get("checkout_head"))
            return base_ssh(ip, cmd, timeout, inp)
        np.ssh = watch
        self.run_at(1000 + 3 * self.HOUR)
        self.assertEqual(seen, ["new"])
        self.assertNotIn("checkout_head", self.sl)


class RealignWithARealRepo(unittest.TestCase):
    """changed_files against real git history: the tests above fake it, so a wrong range or a missing
    --no-renames would stay green there."""

    HOUR = 3600

    def setUp(self):
        self.saved = {k: getattr(np, k) for k in ("ssh", "mac", "slot_busy", "log", "APP_DIR")}
        self.addCleanup(lambda: [setattr(np, k, v) for k, v in self.saved.items()])
        self.repo = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.repo, True)
        np.APP_DIR = self.repo
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.email", "t@example.com")
        self.git("config", "user.name", "t")
        self.node_head = None
        self.cmds = []
        def fake_ssh(ip, cmd, timeout=120, inp=None):
            self.cmds.append(cmd)
            if "healthz" in cmd:
                return R(0, '{"losslessRestart":true}')
            if "rev-parse HEAD" in cmd:
                return R(0, self.node_head + "\n") if self.node_head else R(255)
            return R(0)
        np.ssh, np.slot_busy, np.log = fake_ssh, (lambda m, running_only=False: 0), (lambda m: None)
        np.mac = lambda method, path, body=None, timeout=30: None

    def git(self, *args):
        return subprocess.run(["git", "-C", self.repo, *args], capture_output=True, text=True, check=True).stdout.strip()

    def commit(self, files, remove=()):
        for rel, body in files.items():
            full = os.path.join(self.repo, rel)
            os.makedirs(os.path.dirname(full), exist_ok=True)
            with open(full, "w") as fh:
                fh.write(body)
        for rel in remove:
            self.git("rm", "-q", rel)
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "c")
        return self.git("rev-parse", "HEAD")

    def lap(self, sl, target, t):
        np.align_permanent(sl, "1.2.3.4", "1", target, 0, now=t)

    def restarts(self): return [c for c in self.cmds if "systemctl restart" in c]

    def test_a_deferred_server_commit_is_recovered_by_the_next_docs_only_commit(self):
        base = self.commit({"server-rs/src/main.rs": "1", "docs/a.md": "1"})
        a = self.commit({"server-rs/src/main.rs": "2"})
        b = self.commit({"docs/a.md": "2"})
        sl = {"machine_id": "m1", "aligned": base, "aligned_at": 1000, "slots": 3}
        self.lap(sl, a, 1000 + 60)                 # A touches the server but the node realigned a minute ago
        self.assertEqual(self.restarts(), [])
        self.assertEqual(sl["realign_deferred"]["why"], "min-interval")
        self.lap(sl, b, 1000 + 3 * self.HOUR)      # B is docs only, yet the node still owes A
        self.assertEqual(len(self.restarts()), 1)
        self.assertEqual(sl["aligned"], b)

    def test_a_docs_only_range_never_realigns(self):
        base = self.commit({"server-rs/src/main.rs": "1", "docs/a.md": "1"})
        b = self.commit({"docs/a.md": "2", "client/x.tsx": "1"})
        sl = {"machine_id": "m1", "aligned": base, "aligned_at": 1000, "slots": 3}
        self.lap(sl, b, 1000 + 10 * self.HOUR)
        self.assertEqual(self.restarts(), [])

    def test_moving_a_node_file_out_of_the_node_paths_counts(self):
        base = self.commit({"server-rs/src/main.rs": "same file body\n" * 20})
        moved = self.commit({"tools/app.ts": "same file body\n" * 20}, remove=["server-rs/src/main.rs"])
        self.assertIn("server-rs/src/main.rs", np.changed_files(base, moved))
        sl = {"machine_id": "m1", "aligned": base, "aligned_at": 1000, "slots": 3}
        self.lap(sl, moved, 1000 + 10 * self.HOUR)
        self.assertEqual(len(self.restarts()), 1)

    def test_a_node_moved_by_hand_realigns_even_when_the_range_since_aligned_is_docs_only(self):
        base = self.commit({"server-rs/src/main.rs": "1", "docs/a.md": "1"})
        s = self.commit({"server-rs/src/main.rs": "2"})
        d = self.commit({"docs/a.md": "2"})
        sl = {"machine_id": "m1", "aligned": s, "aligned_at": 1000, "slots": 3}   # saved: s, but the checkout sits on base
        self.node_head = base
        self.lap(sl, d, 1000 + 3 * self.HOUR)
        self.assertEqual(len(self.restarts()), 1)

    def test_a_checkout_that_worked_with_a_deferred_restart_is_realigned_on_the_next_lap(self):
        """The checkout moves HEAD to A, a card starts, the restart waits. HEAD is A, the server still runs
        base: the next lap must diff base..A (server code), not A..A (empty, the server stays old forever)."""
        base = self.commit({"server-rs/src/main.rs": "1", "docs/a.md": "1"})
        a = self.commit({"server-rs/src/main.rs": "2"})
        sl = {"machine_id": "m1", "aligned": base, "aligned_at": 1000, "slots": 3}
        busy, checkouts = {"n": 0}, []
        np.slot_busy = lambda m, running_only=False: busy["n"] if running_only else 0
        self.addCleanup(setattr, np, "set_slots", np.set_slots)
        np.set_slots = lambda sl, key, n: sl.__setitem__("slots", n) or True
        def ssh_after_checkout(ip, cmd, timeout=120, inp=None):
            self.cmds.append(cmd)
            if "checkout -q -B main" in cmd:
                self.node_head = a
                busy["n"] = 0 if checkouts else 1    # a card starts between the count and the restart, once
                checkouts.append(1)
            if "healthz" in cmd:
                return R(0, '{"losslessRestart":false}')   # not lossless: a restart waits for zero turns
            if "rev-parse HEAD" in cmd:
                return R(0, (self.node_head or base) + "\n")
            return R(0)
        np.ssh = ssh_after_checkout
        self.node_head = base
        self.lap(sl, a, 1000 + 3 * self.HOUR)
        self.assertEqual(self.restarts(), [])
        self.assertEqual(sl["aligned"], base)
        self.assertEqual(sl.get("checkout_head"), a)
        busy["n"] = 0
        self.lap(sl, a, 1000 + 3 * self.HOUR + 60)
        self.assertEqual(len(self.restarts()), 1)
        self.assertEqual(sl["aligned"], a)

    def test_a_restart_that_timed_out_after_the_checkout_is_not_forgotten(self):
        base = self.commit({"server-rs/src/main.rs": "1"})
        a = self.commit({"server-rs/src/main.rs": "2"})
        b = self.commit({"docs/a.md": "2"})
        sl = {"machine_id": "m1", "aligned": base, "aligned_at": 1000, "slots": 3}
        self.node_head = base
        real = np.ssh
        def flaky(ip, cmd, timeout=120, inp=None):
            if "checkout -q -B main" in cmd:
                self.node_head = a
            if "systemctl restart" in cmd:
                raise subprocess.TimeoutExpired(cmd, timeout)
            return real(ip, cmd, timeout, inp)
        np.ssh = flaky
        with self.assertRaises(subprocess.TimeoutExpired):
            self.lap(sl, a, 1000 + 3 * self.HOUR)
        np.ssh = real
        self.lap(sl, b, 1000 + 6 * self.HOUR)    # docs only after A: the server still owes A
        self.assertEqual(sl["aligned"], b)

    def test_server_code_imports_nothing_the_node_checkout_would_not_pull(self):
        """The list of paths is the contract: a client/ file imported by server code would be a change the node never gets."""
        repo = os.path.abspath(os.path.join(HERE, "..", ".."))
        files = subprocess.run(["git", "-C", repo, "ls-files", "server", "shared", "services", "native", "server.ts"],
                               capture_output=True, text=True).stdout.split()
        bad = []
        for f in files:
            if not re.search(r"\.[cm]?[jt]sx?$", f) or np.NODE_CODE_IGNORED.search(f) or not os.path.exists(os.path.join(repo, f)):
                continue
            with open(os.path.join(repo, f), errors="ignore") as fh:
                for m in re.finditer(r"""(?:from|import\()\s*["']((?:\.\./)+)([^"']+)["']""", fh.read()):
                    target = os.path.normpath(os.path.join(os.path.dirname(f), m.group(1) + m.group(2)))
                    if not target.startswith("..") and not np.runs_on_node(target + ".ts") and not np.runs_on_node(target):
                        bad.append(f"{f} -> {target}")
        self.assertEqual(bad, [])


class FakeNode:
    """A stateful stand-in for the permanent node: the unit's drop-in directory is a real folder, the
    drop-in script runs in real bash against it (with a fake systemctl), and the repo, the environment of
    the running server and the unit's KillMode follow what the commands do to them."""

    def __init__(self, root, commits=("old",)):
        self.dir = os.path.join(root, "topics.service.d")
        self.bin = os.path.join(root, "bin")
        self.sysctl_log = os.path.join(root, "systemctl.log")
        os.makedirs(self.bin)
        with open(os.path.join(self.bin, "systemctl"), "w") as f:
            f.write(f'#!/bin/bash\necho "$@" >> {self.sysctl_log}\n')
        os.chmod(os.path.join(self.bin, "systemctl"), 0o755)
        self.real_run = subprocess.run   # np.subprocess is this same module: tests patch its run
        self.commits, self.head = set(commits), commits[0]
        self.server_has_bridge = False    # the running server was started with TOPICS_AI_BRIDGE=1
        self.killmode = "control-group"   # as the loaded unit says
        self.reloads = self.restarts = 0
        self.checkouts = []               # (commit, exit code)
        self.origin = set()               # what origin/main holds after a fetch
        self.broken = set()               # commits on origin whose checkout fails on the node
        self.dropin_unwritable = False
        self.up = True                    # something answers on the server's port
        self.detaches = True              # a server with the bridge keeps its turns through a restart; the Rust one said it did not until 3.0

    def dropin(self):
        try:
            with open(os.path.join(self.dir, "lossless.conf")) as f:
                return f.read()
        except FileNotFoundError:
            return None

    def _sysctl_calls(self):
        if not os.path.exists(self.sysctl_log):
            return ""
        with open(self.sysctl_log) as f:
            return f.read()

    def _restart(self):
        self.restarts += 1
        self.server_has_bridge = "TOPICS_AI_BRIDGE=1" in (self.dropin() or "")

    def ssh(self, ip, cmd, timeout=120, inp=None):
        if "healthz" in cmd:
            return R(0, '{"losslessRestart":%s}' % ("true" if self.server_has_bridge and self.detaches else "false")) if self.up else R(7)
        if "/environ" in cmd:
            return R(0 if self.server_has_bridge else 1)
        if "show topics.service -p KillMode" in cmd:
            return R(0, self.killmode + "\n")
        if "pgrep" in cmd:
            return R(0, "0\n")
        if cmd == "systemctl daemon-reload":
            self.reloads += 1
            self.killmode = "process" if "KillMode=process" in (self.dropin() or "") else "control-group"
            return R(0)
        if "lossless.conf" in cmd:
            if self.dropin_unwritable:
                return R(1, "", "Read-only file system")
            before = self._sysctl_calls()
            env = {**os.environ, "PATH": self.bin + ":/usr/bin:/bin"}
            p = self.real_run(["bash", "-c", cmd.replace("/etc/systemd/system/topics.service.d", self.dir)],
                              capture_output=True, text=True, env=env)
            if "daemon-reload" in self._sysctl_calls()[len(before):]:
                self.reloads += 1
                self.killmode = "process" if "KillMode=process" in (self.dropin() or "") else "control-group"
            return R(p.returncode, p.stdout, p.stderr)
        m = re.search(r"git merge-base --is-ancestor (\w+) origin/main", cmd)
        if m:
            self.commits |= self.origin   # the fetch before it; everything the node has came from origin
            return R(0 if m.group(1) in self.commits else 1)
        m = re.search(r"git checkout -q -B main (\w+)", cmd)
        if m:
            c = m.group(1)
            rc = 0 if c in self.commits and c not in self.broken else 128
            self.checkouts.append((c, rc))
            if rc:
                return R(rc, "", "fatal: unable to read tree")
            self.head = c
            if "systemctl restart" in cmd:
                self._restart()
            return R(0)
        if "systemctl restart" in cmd:
            self._restart()
            return R(0)
        return R(0)


class LosslessRealign(unittest.TestCase):
    """@covers LOSSLESS-03

    The pool makes the node's restart lossless before trusting it, moves the node's main to the Mac commit
    once that commit is on origin/main (before, the node waits untouched), and realigns at full seats once
    the node is lossless."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="np-", dir="/tmp")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.node = FakeNode(self.tmp)
        self.mac_commit, self.running = "mac1", 0
        self.patches, self.scp, self.logs = [], [], []
        self.saved = {k: getattr(np, k) for k in ("ssh", "mac", "slot_busy", "commit_of_mac", "tunnel_alive", "save_state", "log", "ST", "APP_DIR", "REALIGN_MIN_S")}
        self.saved_run = np.subprocess.run
        np.REALIGN_MIN_S = 0   # these benches realign commit after commit: the interval has its own bench below
        np.ssh = self.node.ssh
        np.mac = lambda method, path, body=None, timeout=30: self.patches.append(body["slots"])
        np.slot_busy = lambda m, running_only=False: self.running
        np.commit_of_mac = lambda: self.mac_commit
        np.tunnel_alive = lambda sl: True
        np.save_state = lambda s: None
        np.log = self.logs.append
        np.ST = self.tmp
        np.APP_DIR = "/mac/app"
        np.subprocess.run = self.fake_run
        np.known_file = lambda ip: os.path.join(self.tmp, "known")
        self.slots = np.permanent_slots(0)
        self.state = {"slots": {"1": {"n": 1, "server_id": 7, "ready": True, "machine_id": "m1", "slots": self.slots, "aligned": "old"}}}
        self.fx = {"id": 7, "name": "node", "public_net": {"ipv4": {"ip": "1.2.3.4"}}}

    def tearDown(self):
        for k, v in self.saved.items():
            setattr(np, k, v)
        np.subprocess.run = self.saved_run

    def fake_run(self, args, **kwargs):
        out = ""
        if args[0] == "git" and "rev-parse" in args:
            out = self.mac_commit + "\n"
        elif args[0] == "git" and "diff" in args:
            out = "server-rs/src/main.rs\n"   # the Mac commits since the aligned one touch node code
        elif args[0] == "scp":
            self.scp.append(args)
        return type("Done", (), {"returncode": 0, "stdout": out, "stderr": ""})()

    def lap(self):
        np.ensure_permanent(self.state, self.fx)
        return self.state["slots"]["1"]

    def test_todays_node_catches_up_to_the_mac_commit_and_then_never_loses_seats(self):
        """No bridge in the server, control-group unit, 2 turns: the 13-hour case."""
        n, self.running = self.node, 2
        n.origin.add("mac1")
        self.lap()
        self.assertEqual(n.head, "old", "turns in flight on a node that is not lossless yet: no restart")
        self.assertEqual(self.patches, [0], "no new cards: seats closed, the turns in flight finish")
        self.running = 1
        self.lap()
        self.assertEqual(n.head, "old")
        self.running = 0
        sl = self.lap()
        self.assertEqual(n.head, "mac1", "reaches the Mac commit as soon as the turns of that moment are over")
        self.assertEqual([rc for _, rc in n.checkouts], [0], "no exit 128")
        self.assertEqual(sl["aligned"], "mac1")
        self.assertEqual(self.patches, [0, self.slots], "closed while waiting, full seats back right after the restart")
        seats_moves = len(self.patches)
        # from here the node is lossless: a second commit, 2 turns in flight, realigns at once
        self.mac_commit, self.running = "mac2", 2
        n.origin.add("mac2")
        self.lap()
        self.assertEqual(n.head, "mac2")
        self.assertEqual(len(self.patches), seats_moves, "seats do not move: lossless realign with turns in flight")
        self.assertEqual(n.restarts, 2)
        self.assertEqual(n.reloads, 1, "the drop-in was written once")

    def test_dropin_that_is_already_right_is_not_reloaded(self):
        self.node.server_has_bridge = True
        self.node.origin.add("mac1")
        self.lap()
        self.assertIn("KillMode=process", self.node.dropin())
        self.assertIn("Environment=TOPICS_AI_BRIDGE=1", self.node.dropin())
        self.assertEqual(self.node.reloads, 1)
        self.lap()
        self.lap()
        self.assertEqual(self.node.reloads, 1, "no daemon-reload while the file is unchanged")

    def test_a_mac_commit_not_on_origin_waits_without_touching_the_node(self):
        """A land of the Mac not pushed yet: start-prod on the node would refuse it (13/12, restart every minute)."""
        n = self.node
        n.server_has_bridge, n.killmode = True, "process"
        sl = self.lap()
        sl = self.lap()
        self.assertEqual((n.head, n.checkouts, n.restarts), ("old", [], 0), "no checkout, no restart")
        self.assertEqual(self.patches, [], "seats untouched")
        self.assertNotIn("align_failed", sl, "waiting is not a failure")
        self.assertNotIn("behind_since", sl, "the clock behind does not run on a commit the node cannot serve")
        self.assertEqual(sum("origin/main" in m for m in self.logs), 1, "said once, not every lap")
        n.origin.add("mac1")   # the push after the land
        sl = self.lap()
        self.assertEqual((n.head, sl["aligned"]), ("mac1", "mac1"))
        self.assertNotIn("waiting_origin", sl)

    def test_commit_on_origin_ships_nothing(self):
        self.node.origin.add("mac1")
        self.node.server_has_bridge, self.node.killmode = True, "process"
        self.lap()
        self.assertEqual(self.node.head, "mac1")
        self.assertEqual(self.scp, [])

    def test_a_failure_keeps_the_last_stderr_and_the_time_behind(self):
        self.node.server_has_bridge = True
        self.node.origin.add("mac1")
        self.node.broken.add("mac1")
        self.state["slots"]["1"]["behind_since"] = 500
        sl = self.lap()
        self.assertEqual(sl["align_failed"], "mac1")
        self.assertIn("unable to read tree", sl["align_error"])
        self.assertEqual(sl["behind_since"], 500, "the node is still behind: the clock is not reset")
        self.lap()
        self.assertEqual(self.state["slots"]["1"]["behind_since"], 500)

    def test_a_dropin_that_cannot_be_written_keeps_the_old_cap_and_says_why(self):
        self.node.dropin_unwritable, self.running = True, 2
        sl = self.lap()
        self.assertEqual(self.patches, [], "no early cap: the 6 hours stay the safety net")
        self.assertEqual(self.node.head, "old")
        self.assertTrue(any("Read-only file system" in m for m in self.logs), self.logs)
        self.assertNotIn("capped", sl)

    def test_overflow_label_only_on_governed_runners(self):
        """node-0 (exempt from the governor, prepares main) and the light runners never get it."""
        lab = lambda *n: [{"name": x} for x in n]
        runners = [
            {"id": 10, "name": "topics-permanent-node-0", "labels": lab("permanent-prep", "permanent-release")},
            {"id": 11, "name": "topics-permanent-node-1", "labels": lab("permanent", "permanent-release")},
            {"id": 12, "name": "topics-permanent-node-2", "labels": lab("permanent", "permanent-overflow")},
            {"id": 13, "name": "topics-permanent-node-3", "labels": lab("permanent", "permanent-overflow-held", "pn-9-1")},
            {"id": 14, "name": "topics-permanent-node-4", "labels": lab("permanent")},
            {"id": 15, "name": "topics-permanent-node-light-1", "labels": lab("permanent-light")},
            {"id": 16, "name": "topics-permanent-node-5", "labels": lab("permanent")},
            {"id": 17, "name": "topics-permanent-node-1", "labels": lab("permanent", "pn-801-1")},
        ]
        # 17: booked before the deploy (pn-*, no -held marker): the release gives it back.
        self.assertEqual(np.overflow_targets(runners, 4), [11, 14])
        # The light label (12/12) is missing on every governed runner here, the booked and held ones aside.
        # Only runners 1..LIGHT_GOVERNED get it (14 is runner 4): the rest stay unbookable by light jobs.
        self.assertEqual(np.overflow_targets(runners, 4, np.LIGHT_LABEL), [11, 12])
        with open(os.path.join(HERE, "node-pool")) as f:
            self.assertIn('"permanent-overflow-label": add_overflow_label', f.read(), "label-only command, no ci-runners.sh restart")
        with open(os.path.join(HERE, "..", "permanent-node", "ci-runners.sh")) as f:
            body = f.read()
        self.assertIn("0) l=permanent-prep,permanent-release ;;", body, "node-0 registers without the overflow label")
        self.assertIn("*) l=permanent,permanent-release,permanent-overflow\n", body)
        self.assertIn('[ "$i" -le "$N_GOVERNED_LIGHT" ] && l=$l,permanent-light ;;', body)
        self.assertEqual(np.LIGHT_GOVERNED, 2)

    def test_one_text_for_new_nodes_the_runners_script_and_the_lap(self):
        text = np.lossless_dropin()
        self.assertIn(text.rstrip("\n"), np.recipe(), "new nodes get the same drop-in at birth")
        with open(os.path.join(HERE, "..", "permanent-node", "ci-runners.sh")) as f:
            self.assertIn("/root/topics-lossless.conf", f.read())
        self.assertIn("topics-lossless.conf", np.PERMANENT_FILES)

    def test_node_lossless_says_why_it_is_not(self):
        n = self.node
        n.server_has_bridge, n.killmode = True, "control-group"
        self.assertFalse(np.node_lossless("1.2.3.4"))
        self.assertTrue(any("KillMode" in m for m in self.logs), self.logs)
        self.logs.clear()
        n.killmode, n.server_has_bridge = "process", False
        self.assertFalse(np.node_lossless("1.2.3.4"))
        self.assertTrue(any("losslessRestart" in m for m in self.logs), self.logs)
        self.logs.clear()
        n.server_has_bridge = True
        self.assertTrue(np.node_lossless("1.2.3.4"))
        self.assertEqual(self.logs, [])
        np.ssh = lambda *a, **k: R(255)
        self.assertFalse(np.node_lossless("1.2.3.4"))
        self.assertTrue(any("ssh" in m for m in self.logs), self.logs)

    def test_a_drop_in_on_disk_but_never_loaded_is_reloaded_and_marks_the_node_pending(self):
        """#9: the file is already right, systemd never read it: no `written`, yet the node is not lossless."""
        n, self.running = self.node, 2
        n.origin.add("mac1")
        os.makedirs(n.dir)
        with open(os.path.join(n.dir, "lossless.conf"), "w") as f:
            f.write(np.lossless_dropin())
        self.assertEqual(n.killmode, "control-group")
        sl = self.lap()
        self.assertEqual(n.reloads, 1, "daemon-reload although the file is unchanged")
        self.assertEqual(n.killmode, "process")
        self.assertTrue(sl.get("lossless_pending"), "the running server predates the unit change")
        self.assertEqual(self.patches, [0], "and the seats close for the restart")
        self.lap()
        self.assertEqual(n.reloads, 1, "loaded now: the next lap does not reload again")

    def test_a_restart_that_is_not_lossless_closes_the_seats_before_the_checkout_and_looks_again(self):
        """#8: free node, seats closed BEFORE fetch/checkout/bun install; a card that slips in stops the restart."""
        n, events = self.node, []
        n.server_has_bridge = False   # not lossless: the running server has no broker
        n.commits.add("mac1")
        np.mac = lambda method, path, body=None, timeout=30: (self.patches.append(body["slots"]), events.append(("seats", body["slots"])))
        inner = n.ssh

        def ssh(ip, cmd, timeout=120, inp=None):
            if "checkout -q" in cmd:
                events.append(("checkout",))
                if self.slip_in:
                    self.running = 1   # a card started while the checkout ran
            elif "systemctl restart" in cmd:
                events.append(("restart",))
            return inner(ip, cmd, timeout, inp)

        np.ssh = ssh
        self.slip_in = True
        sl = self.lap()
        self.assertEqual([e for e in events if e[0] != "restart"], [("seats", 0), ("checkout",)], "closed first")
        self.assertNotIn(("restart",), events, "no restart with a card in flight")
        self.assertEqual(n.restarts, 0)
        self.assertTrue(sl.get("capped"))
        self.assertEqual(sl["slots"], 0, "the hold stays")
        self.assertNotEqual(sl.get("aligned"), "mac1")
        events.clear()
        self.slip_in, self.running = False, 0
        sl = self.lap()
        names = [e[0] for e in events if e[0] != "checkout"]
        self.assertEqual(names, ["restart", "seats"], "restart at zero turns, seats back after it")
        self.assertEqual(events[-1], ("seats", self.slots))
        self.assertEqual(n.restarts, 1)
        self.assertEqual(sl["aligned"], "mac1")

    def test_a_lossless_node_does_not_close_the_seats_for_a_realign(self):
        n, self.running = self.node, 2
        n.server_has_bridge, n.killmode = True, "process"
        n.commits.add("mac1")
        self.lap()
        self.assertEqual(self.patches, [])
        self.assertEqual(n.restarts, 1)

    def test_a_hold_is_on_disk_before_the_seats_move(self):
        """A crash of the pool between laps finds `capped` in the state, never seats at 0 with no memory of it."""
        order = []
        np.save_state = lambda s: order.append(("saved", bool(s["slots"]["1"].get("capped"))))
        np.mac = lambda method, path, body=None, timeout=30: order.append(("seats", body["slots"]))
        self.node.origin.add("mac1")
        self.running = 2
        self.lap()
        self.assertEqual(order[:2], [("saved", True), ("seats", 0)])

    def test_a_queue_does_not_keep_the_node_from_draining(self):
        """#7: a seat freed between laps is refilled by the dispatcher while a queue waits. Seats at 0: the node drains."""
        n, state = self.node, {"seats": self.slots, "queue": 20}
        self.running = 2

        def mac(method, path, body=None, timeout=30):
            state["seats"] = body["slots"]
            self.patches.append(body["slots"])
        np.mac = mac
        n.commits.add("mac1")
        laps = 0
        for laps in range(1, 7):
            self.lap()
            if n.restarts:
                break
            self.running -= 1   # a card ends between two laps
            while self.running < state["seats"] and state["queue"]:   # the dispatcher poll refills the free seat
                self.running += 1
                state["queue"] -= 1
        self.assertEqual(n.restarts, 1, "the node drained and restarted")
        self.assertLessEqual(laps, 3)
        self.assertEqual(state["seats"], self.slots, "the seats are back after the restart")
        self.assertGreater(state["queue"], 0, "the queue was still waiting: it never held the node")

    def test_a_failed_realign_of_this_commit_does_not_restart_the_server(self):
        """#5: align_failed == commit: the checkout may be there with a failed bun install; no adoption restart."""
        n = self.node
        n.commits.add("mac1")
        self.running = 1
        self.lap()   # writes the drop-in and holds (pending), no restart yet
        self.assertEqual(n.restarts, 0)
        sl = self.state["slots"]["1"]
        self.assertTrue(sl.get("lossless_pending"))
        sl.update({"aligned": "old", "align_failed": "mac1"})
        self.running = 0
        self.lap()
        self.assertEqual(n.restarts, 0, "no restart on a commit whose realign failed")
        self.assertTrue(sl.get("lossless_pending"), "left to the realign retry")

    def down(self):
        """01/01/2027: the node moved to a commit whose server its compiler could not build. The pool
        restarted the service at every lap, 87 times, and every lap ended 0."""
        self.node.origin.add("mac1")
        self.lap()
        self.node.up, self.node.restarts = False, 0

    def test_a_server_that_is_never_lossless_is_restarted_once_and_keeps_its_seats(self):
        self.node.detaches = False
        self.node.origin.add("mac1")
        for _ in range(5):
            sl = self.lap()
        self.assertEqual((self.node.restarts, self.node.reloads), (1, 1), "the realign: a restart changes nothing of what it answers")
        self.assertEqual((sl["slots"], sl.get("capped"), sl.get("lossless_pending")), (self.slots, None, None))
        self.running, self.mac_commit = 1, "mac2"
        self.node.origin.add("mac2")
        self.lap()
        self.assertEqual(self.node.head, "mac1", "a restart would cut the turn in flight: it waits")
        self.running = 0
        self.lap()
        self.assertEqual((self.node.head, self.node.restarts), ("mac2", 2))

    def test_a_server_that_does_not_answer_is_not_restarted(self):
        self.down()
        for _ in range(5):
            self.lap()
        self.assertEqual(self.node.restarts, 0, "a restart ends the build before it is done")
        self.node.up = True
        self.assertEqual((self.lap()["slots"], self.node.restarts), (self.slots, 0))

    def test_a_server_that_does_not_answer_still_gets_the_next_commit(self):
        self.down()
        self.node.origin.add("mac2")
        self.mac_commit = "mac2"
        self.lap()
        self.assertEqual(self.node.head, "mac2", "it may be the cure")

    def test_a_server_down_for_a_quarter_of_an_hour_is_said_once_and_fails_the_lap(self):
        self.down()
        said = lambda: len([m for m in self.logs if "non risponde da" in m])
        sl = self.lap()
        sl["down_since"] -= np.DOWN_ALARM_S - 60
        self.lap()
        self.assertEqual((said(), self.giro()), (0, 0), "a first build takes ten minutes: not yet")
        sl["down_since"] -= 120
        self.lap()
        self.lap()
        self.assertEqual((said(), self.giro()), (1, 1))
        self.node.up = True
        self.lap()
        self.assertEqual((sl.get("down_since"), self.giro()), (None, 0))

    def giro(self):
        swap = {"local_role": lambda: "primary", "uplink_giro": lambda role: None, "permanent_server": lambda: None,
                "pool_servers": lambda: [], "sweep_stale_bundles": lambda: None, "Lock": NoLock, "load_state": lambda: self.state,
                "run_harness_sync": lambda targets, force=False: None}
        kept = {k: getattr(np, k) for k in swap}
        vars(np).update(swap)
        try:
            return np.giro()
        finally:
            vars(np).update(kept)


class TheNodeGetsItsServerReady(unittest.TestCase):
    """01/01/2027: the node has no GitHub login, so it compiled its server for ten minutes, and would have started
    the same one again at the next version; it had no front end, so the server was judged not healthy. Both are
    carried to it before it moves. What the node does with them is the real script, in a home of its own."""
    KEY, OLD, WAY_BACK = "a" * 40, "b" * 40, "c" * 40

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="np-", dir="/tmp")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home, self.app = os.path.join(self.tmp, "home"), os.path.join(self.tmp, "app")
        self.write("home/topics-app/.git/HEAD", "x")
        self.write("home/topics-app/public/index.html", "old page")
        self.write("home/topics-app/public/assets/old.js", "old")
        self.write("home/.topics/server-engine-healthy", f"{self.WAY_BACK}\t/x\n")
        for k in (self.OLD, self.WAY_BACK):
            self.write(f"home/.topics/server-rs/{k}/topics-server-rs", "x")
        self.write("app/scripts/server-program-key.sh", f"echo {self.KEY}")
        self.write("app/scripts/pinned-bun.sh", f"echo {self.tmp}/bun")
        self.write("bun", f"""#!/bin/bash
echo "$*" >> {self.tmp}/bun.log
[ -f {self.tmp}/red ] && {{ echo "run 1 ended failure"; exit 1; }}
cp {self.tmp}/built "$6/topics-server-rs"; echo "$6/topics-server-rs"
""", 0o755)
        self.program_says(self.KEY)
        self.write("data/releases/new/public/.bundle-generations.json", json.dumps({"generations": [{"assets": ["a.js", "a.js.br"]}, {"assets": ["gone.js"]}]}))
        self.write("data/releases/new/public/index.html", "new page")
        self.write("data/releases/new/.release-ok", "{}")
        for name in ("a.js", "a.js.br", "gone.js"):
            self.write(f"data/releases/new/public/assets/{name}", name, 0o444)
        kept = {k: getattr(np, k) for k in ("ssh", "scp", "APP_DIR", "APP_DATA", "ST")}
        self.addCleanup(lambda: vars(np).update(kept))
        np.APP_DIR, np.APP_DATA, np.ST = self.app, os.path.join(self.tmp, "data"), self.tmp
        np.scp = lambda ip, file, dest, timeout, known=None: shutil.copy(file, self.tmp + dest)
        os.makedirs(self.tmp + "/tmp")
        np.ssh = self.node

    def write(self, path, text, mode=0o644):
        path = os.path.join(self.tmp, path)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write(text)
        os.chmod(path, mode)

    def read(self, path):
        try:
            with open(os.path.join(self.tmp, path)) as f:
                return f.read()
        except FileNotFoundError:
            return None

    def program_says(self, key):
        self.write("built", f"""#!/bin/bash\n[ "$1" = --program ] && echo '{{"commit":"c","key":"{key}"}}'\n""")

    def node(self, ip, cmd, timeout=120, inp=None):
        """`su - topics -c <script> args` is a bash of its own, in the node user's home."""
        for a, b in (("su - topics -c", "bash -c"), ("/home/topics", self.home), ("/tmp/topics-coming", self.tmp + "/tmp/topics-coming"),
                     ("sha256sum -c --status", "shasum -a 256 -c --status")):
            cmd = cmd.replace(a, b)
        return subprocess.run(["bash", "-c", cmd], capture_output=True, text=True, env={"HOME": self.home, "PATH": "/usr/bin:/bin"})

    def test_it_gets_the_program_and_the_front_end_of_the_commit_once(self):
        self.assertEqual(np.bring_release("1.2.3.4", "new"), (True, ""))
        self.assertIn(f"fetch {self.app} new linux-x64 ", self.read("bun.log"))
        self.assertIn(self.KEY, self.read(f"home/.topics/server-rs/{self.KEY}/topics-server-rs"))
        self.assertEqual(self.read("home/topics-app/public/index.html"), "new page")
        self.assertEqual(sorted(os.listdir(self.home + "/topics-app/public/assets")), ["a.js", "a.js.br"], "the old ones do not pile up")
        self.assertEqual(sorted(os.listdir(self.home + "/.topics/server-rs")), [self.KEY, self.WAY_BACK], "the way back stays, the rest goes")
        self.assertEqual(os.listdir(self.tmp + "/tmp"), [], "nothing left where it landed")
        np.scp = None   # a second time nothing travels
        self.assertEqual(np.bring_release("1.2.3.4", "new"), (True, ""))

    def test_a_program_of_another_key_is_not_kept(self):
        self.program_says("d" * 40)
        ready, why = np.bring_release("1.2.3.4", "new")
        self.assertFalse(ready)
        self.assertEqual(os.listdir(f"{self.home}/.topics/server-rs/{self.KEY}"), [])
        self.assertIsNotNone(self.read(f"home/.topics/server-rs/{self.OLD}/topics-server-rs"), "and nothing is forgotten for it")

    def test_the_front_end_of_another_version_is_not_sent_for_this_one(self):
        """The program is ready before the release folder is: the checkout still holds the version before."""
        for f in (".bundle-generations.json", "index.html"):
            self.write(f"app/public/{f}", json.dumps({"generations": [{"assets": []}]}) if f[0] == "." else "page of the version before")
        os.remove(self.tmp + "/data/releases/new/.release-ok")
        self.assertFalse(np.bring_release("1.2.3.4", "new")[0])
        shutil.move(self.tmp + "/data/releases/new", self.tmp + "/later")
        self.assertFalse(np.bring_release("1.2.3.4", "new")[0])
        self.assertEqual(self.read("home/topics-app/public/index.html"), "old page")
        shutil.rmtree(self.tmp + "/data/releases")   # no releases at all: the checkout is what runs
        self.assertEqual(np.bring_release("1.2.3.4", "new"), (True, ""))

    def test_a_cut_front_end_leaves_the_one_before(self):
        big = os.path.join(self.tmp, "data/releases/new/public/assets/a.js")
        os.chmod(big, 0o644)
        with open(big, "wb") as f:
            f.write(os.urandom(300_000))   # it does not compress: half the archive is half of this file
        whole = np.scp
        def cut(ip, file, dest, timeout, known=None):
            whole(ip, file, dest, timeout)
            if dest.endswith("bundle.tgz"):
                os.truncate(self.tmp + dest, os.path.getsize(self.tmp + dest) // 2)
        np.scp = cut
        self.assertFalse(np.bring_release("1.2.3.4", "new")[0])
        self.assertEqual((self.read("home/topics-app/public/index.html"), self.read("home/topics-app/public/assets/old.js")), ("old page", "old"))

    def test_the_node_does_not_move_until_they_are_there(self):
        self.write("red", "")
        cmds, logs, seats = [], [], []
        kept = {k: getattr(np, k) for k in ("log", "mac", "slot_busy", "changed_files", "commit_on_origin")}
        self.addCleanup(lambda: vars(np).update(kept))
        np.log, np.slot_busy, np.changed_files = logs.append, (lambda m, running_only=False: 0), (lambda a, b: None)
        np.mac, np.commit_on_origin = (lambda method, path, body=None, timeout=30: seats.append(body)), (lambda ip, c: (True, ""))
        node = np.ssh
        np.ssh = lambda ip, cmd, timeout=120, inp=None: (cmds.append(cmd), node(ip, cmd) if "topics-server-rs" in cmd or "index.html" in cmd else R(0))[1]
        sl = {"machine_id": "m1", "aligned": "old", "slots": 4}
        for _ in range(3):
            np.align_permanent(sl, "1.2.3.4", "1", "new", 0)
        self.assertEqual((sl["aligned"], seats, [c for c in cmds if "checkout" in c or "restart" in c]), ("old", [], []))
        self.assertEqual(len([m for m in logs if "run 1 ended failure" in m]), 1, "said once, with what it waits for")
        os.remove(self.tmp + "/red")
        np.align_permanent(sl, "1.2.3.4", "1", "new", 0)
        self.assertEqual((sl["aligned"], sl.get("waiting_release")), ("new", None))


class StartProdWaitsForItsServer(unittest.TestCase):
    """#6: under KillMode=process the unit is stopped when scripts/start-prod.sh exits, so its cleanup must
    not return before the server child has finished its graceful shutdown (bounded), and after the bound it
    kills only that child, never the detached broker. The real cleanup() is run in bash with the fake children."""

    SCRIPT = os.path.join(HERE, "..", "..", "scripts", "start-prod.sh")

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="sp-", dir="/tmp")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        with open(self.SCRIPT) as f:
            m = re.search(r"^cleanup\(\) \{\n.*?^\}\n", f.read(), re.S | re.M)
        self.assertIsNotNone(m, "cleanup() not found in start-prod.sh")
        self.cleanup_fn = m.group(0)

    def run_cleanup(self, child, wait_s):
        marker, pidfile = os.path.join(self.tmp, "marker"), os.path.join(self.tmp, "child.pid")
        broker = subprocess.Popen(["sleep", "30"], start_new_session=True)   # the detached broker: not our child
        self.addCleanup(lambda: (broker.kill(), broker.wait()))
        harness = f"""
LOCKFILE={self.tmp}/lock; SERVER_PIDFILE={self.tmp}/server.pid; SHUTTING_DOWN=0; WATCH_SUPERVISOR_PID=""
pkill() {{ :; }}   # never touch the real fswatch of the machine running this bench
{self.cleanup_fn}
bash -c "$CHILD" &
SERVER_PID=$!
echo $SERVER_PID > {pidfile}
sleep 0.5   # the child installs its trap
cleanup
"""
        env = {**os.environ, "TOPICS_STOP_WAIT_S": str(wait_s), "MARKER": marker, "CHILD": child}
        p = subprocess.Popen(["bash", "-c", harness], env=env)
        p.wait(timeout=30)
        with open(pidfile) as f:
            pid = int(f.read())
        self.addCleanup(self.kill_quietly, pid)   # a broken cleanup() would leave the fake server running
        return marker, pid, broker

    @staticmethod
    def kill_quietly(pid):
        try:
            os.kill(pid, 9)
        except OSError:
            pass

    def alive(self, pid):
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False

    def test_cleanup_returns_only_after_the_server_has_shut_down(self):
        # a server that needs ~1 s to shut down after SIGTERM
        child = 'trap \'sleep 1; echo done > "$MARKER"; exit 0\' TERM; while :; do sleep 0.1; done'
        marker, pid, broker = self.run_cleanup(child, 20)
        self.assertTrue(os.path.exists(marker), "cleanup returned while the server was still shutting down")
        self.assertFalse(self.alive(pid))
        self.assertIsNone(broker.poll(), "the broker survives")

    def test_a_server_that_ignores_sigterm_is_killed_after_the_bound_and_only_it(self):
        child = 'trap "" TERM; while :; do sleep 0.1; done'
        marker, pid, broker = self.run_cleanup(child, 1)
        self.assertFalse(self.alive(pid), "the stuck server child is killed after the bound")
        self.assertIsNone(broker.poll(), "the broker survives")


class DrainIgnoresCardsWithoutATurn(unittest.TestCase):
    """A card waiting on a human answer or a condition has no turn in flight: it must not hold the drain."""
    def count(self, state):
        import sqlite3
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, True)
        path = os.path.join(d, "t.db")
        db = sqlite3.connect(path)
        db.execute("create table tasks (machine_id text, status text, dispatch_state text)")
        db.execute("insert into tasks values ('m1', 'in_progress', ?)", (state,))
        db.commit(); db.close()
        mod = importlib.util.module_from_spec(importlib.util.spec_from_loader("node_pool_db", importlib.machinery.SourceFileLoader("node_pool_db", os.path.join(HERE, "node-pool"))))
        mod.__spec__.loader.exec_module(mod)
        mod.MAC_DB = path
        return mod.slot_busy("m1", running_only=True)

    def test_needs_input_card_does_not_count(self): self.assertEqual(self.count("needs_input"), 0)

    def test_waiting_card_does_not_count(self): self.assertEqual(self.count("waiting"), 0)

    def test_running_card_counts(self): self.assertEqual(self.count("running"), 1)


class PermanentNodeGetsTheGovernor(unittest.TestCase):
    def test_all_three_files_are_copied(self):
        calls = []
        real = np.subprocess.run
        np.subprocess.run = lambda cmd, **kw: calls.append(cmd)
        try:
            np.push_permanent_files("1.2.3.4", "/dev/null")
        finally:
            np.subprocess.run = real
        dests = [c[-1] for c in calls]
        for f in ("ci-runners.sh", "ci-governor.py", "ci-governor.service"):
            self.assertIn(f"root@1.2.3.4:/root/{f}", dests)
            self.assertTrue(os.path.exists(os.path.join(HERE, "..", "permanent-node", f)))


class ModelProbeSendsApiVersion(unittest.TestCase):
    """rotate-model's last check calls count_tokens: without anthropic-version upstream answers 400 even
    for a valid token, so the rotation always ended in failure with the node left drained (30/11)."""
    def test_probe_carries_the_version_header(self):
        script = np.wire_script()
        probe = [l for l in script.splitlines() if "count_tokens" in l]
        self.assertEqual(len(probe), 1)
        self.assertIn('header = "anthropic-version: ', probe[0])


class ClaudeCliStaysCurrent(unittest.TestCase):
    """A node whose Claude CLI is behind does not list the successor model: its cards go elsewhere."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="cu-", dir="/tmp")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.bin = os.path.join(self.tmp, "bin")
        os.makedirs(self.bin)
        self.calls = os.path.join(self.tmp, "calls")
        self.version = os.path.join(self.tmp, "version")
        with open(self.version, "w") as f:
            f.write("2.1.332")
        self.fake("claude", f'echo "$(cat {self.version}) (Claude Code)"')
        self.fake("npm", f'if [ "$1" = view ]; then echo 2.1.354; else echo "$@" >> {self.calls}; printf 2.1.354 > {self.version}; fi')
        self.fake("systemctl", f'echo "systemctl $@" >> {self.calls}')

    def fake(self, name, body):
        path = os.path.join(self.bin, name)
        with open(path, "w") as f:
            f.write("#!/bin/sh\n" + body + "\n")
        os.chmod(path, 0o755)

    def sh(self, *cmd, inp=None):
        env = {**os.environ, "PATH": self.bin + os.pathsep + os.environ["PATH"], "TOPICS_NODE_HOME": self.tmp}
        return subprocess.run(cmd, env=env, input=inp, capture_output=True, text=True, timeout=30)

    def read_calls(self):
        if not os.path.exists(self.calls):
            return []
        with open(self.calls) as f:
            return f.read().splitlines()

    def test_an_old_cli_is_installed_again_once(self):
        r = self.sh("sh", np.CLAUDE_UPDATE_FILE)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), "claude 2.1.332 -> 2.1.354")
        self.sh("sh", np.CLAUDE_UPDATE_FILE)
        self.assertEqual(self.read_calls(), ["install -g --silent @anthropic-ai/claude-code@2.1.354"])

    def test_install_writes_updater_and_timer_and_reloads_only_on_change(self):
        for d in ("usr/local/sbin", "etc/systemd/system"):
            os.makedirs(os.path.join(self.tmp, d))
        # @covers MACHINE-85: the timer reports enabled and active only once `enable --now` ran
        on = os.path.join(self.tmp, "on")
        self.fake("systemctl", f'case "$1" in is-*) test -e {on} ;; *) echo "systemctl $@" >> {self.calls};'
                               f' [ "$1" != enable ] || touch {on} ;; esac')

        def lap():
            r = self.sh("bash", inp=np.claude_update_install(root=self.tmp))
            self.assertEqual(r.returncode, 0, r.stderr)

        enable = "systemctl enable --now -q topics-claude-update.timer"
        lap()
        lap()
        self.assertEqual(self.read_calls(), ["systemctl daemon-reload", enable])
        os.remove(on)
        lap()
        self.assertEqual(self.read_calls(), ["systemctl daemon-reload", enable, enable])
        self.assertTrue(os.access(os.path.join(self.tmp, "usr/local/sbin/topics-claude-update"), os.X_OK))

    def test_new_and_snapshot_nodes_get_the_updater(self):
        np.commit_of_mac = lambda: "abc1234"
        for text in (np.recipe(), np.from_snapshot_user_data()):
            self.assertIn("topics-claude-update.timer", text)
            self.assertNotIn("@CLAUDE_UPDATE@", text)


class BrokenTunnelIsEnded(unittest.TestCase):
    """A tunnel that stops answering is ended before a new one opens, even when the state lost its pid:
    on 15/12 such an ssh spun at 85% CPU for 23 hours and kept every new tunnel from binding."""
    def setUp(self):
        self.saved = {k: getattr(np, k) for k in ("tunnel_alive", "close_tunnel", "known_file", "LPORT")}
        np.close_tunnel = PRISTINE["close_tunnel"]
        np.known_file = lambda ip: "/dev/null"
        np.LPORT = 47000 + os.getpid() % 1000
        self.sl = {"n": 1, "ip": "192.0.2.1", "server_id": 1, "tunnel_pid": 999999}
        mark = f"127.0.0.1:{np.LPORT + 1}:127.0.0.1:3341"
        # stands in for the orphaned ssh: a process whose argv carries this slot's -L, once it has started
        self.orphan = subprocess.Popen(["python3", "-uc", "import time; print(); time.sleep(60)", "-L", mark], stdout=subprocess.PIPE)
        self.orphan.stdout.readline()
        self.spawned = []
        self._popen = np.subprocess.Popen
        real = self._popen
        # only the ssh is faked: subprocess.run (pgrep) goes through Popen too
        np.subprocess.Popen = lambda argv, **k: (self.spawned.append(argv) or type("P", (), {"pid": 1})()) \
            if argv[0] == "ssh" else real(argv, **k)
        np.tunnel_alive = lambda sl: bool(self.spawned)

    def tearDown(self):
        np.subprocess.Popen = self._popen
        for k, v in self.saved.items():
            setattr(np, k, v)
        if self.orphan.poll() is None:
            self.orphan.kill()
        self.orphan.communicate()

    def test_the_orphan_is_ended_before_the_new_ssh(self):
        self.assertTrue(np.open_tunnel(self.sl))
        # wait, not poll: a process on its way out is no longer listed and not yet over
        self.assertEqual(self.orphan.wait(timeout=20), -15, "the old ssh is still running next to the new one")
        self.assertEqual(len(self.spawned), 1)

    def test_the_tunnel_is_never_a_mux_master(self):
        # a ControlPersist from ~/.ssh/config forks the ssh away: the pid we keep would exit at once
        np.open_tunnel(self.sl)
        self.assertIn("ControlPath=none", self.spawned[0])
        self.assertIn("ControlPath=none", np.uplink_argv({**np.UPLINK_DEFAULTS, "ssh": "h", "listener_port": 1,
                                                          "node_port": 2, "api_port": 3, "api_remote_port": 4}, False))


class DeleteForgetsMachine(unittest.TestCase):
    """A deleted hourly server leaves no «Nodo cloud N» row behind; the permanent node keeps its own."""
    def setUp(self):
        self.calls = []
        np.mac = lambda method, path, body=None, timeout=30: self.calls.append((method, path)) or {}
        np.hz = lambda *a, **k: {}
        np.ssh = lambda *a, **k: R(0)
        np.close_tunnel = lambda sl: None
        np.save_state = lambda s: None
        self._run = np.subprocess.run
        np.subprocess.run = lambda *a, **k: R(0)

    def tearDown(self):
        np.subprocess.run = self._run

    def state(self, **slot):
        return {"slots": {"2": {"n": 2, **slot}}}

    def test_hourly_server_row_is_deleted(self):
        s = self.state(server_id=7, machine_id="m2", ip="1.2.3.4", name="x")
        np.delete(s, 2, "fine dell'ora")
        self.assertIn(("DELETE", "/api/machines/m2"), self.calls)
        self.assertEqual(s["slots"]["2"], {"n": 2})

    def test_permanent_node_row_is_kept(self):
        s = self.state(server_id=7, machine_id="m2", fixed=True)
        np.delete(s, 2, "staccato")
        self.assertEqual(self.calls, [])
        self.assertEqual(s["slots"]["2"]["machine_id"], "m2")

    def test_a_refused_delete_does_not_break_the_close(self):
        def refuse(*a, **k): raise OSError("409")
        np.mac = refuse
        s = self.state(server_id=7, machine_id="m2")
        np.delete(s, 2, "fine dell'ora")
        self.assertEqual(s["slots"]["2"], {"n": 2})


class SyncRepoIdentity(unittest.TestCase):
    """The clone the node makes for a run signs commits with the Mac checkout's identity, read by
    the dispatcher and carried in the hook payload (`git_author_name`/`git_author_email`), never one
    of the node's own: a foreign author is exactly what the land (LAND-13) refuses.

    @covers LAND-13
    """

    def setUp(self):
        real, ssh = np.subprocess.run, np.ssh
        self.addCleanup(lambda: (setattr(np.subprocess, "run", real), setattr(np, "ssh", ssh)))
        self.tmp = tempfile.mkdtemp()
        np.ST = self.tmp
        self.ssh_scripts = []
        np.ssh = lambda ip, cmd, timeout=120, inp=None: (self.ssh_scripts.append(cmd), R(0))[1]
        self.subprocess_calls = []

        def fake_run(args, **kwargs):
            self.subprocess_calls.append(args)
            if "bundle" in args and "create" in args:
                open(args[args.index("create") + 1], "wb").close()

            class Done:
                returncode = 0
                stdout = "refs/remotes/origin/main"
                stderr = ""
            return Done()

        np.subprocess.run = fake_run

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_node_clone_gets_the_checkout_identity_as_local_config(self):
        sl = {"ip": "1.2.3.4", "server_id": "s1", "n": 1}
        np.sync_repo(sl, "https://github.com/acme/alpha", "/Users/me/alpha", "Ada Lovelace", "ada@example.test")

        scripts = [c for c in self.ssh_scripts if "config user.name" in c]
        self.assertEqual(len(scripts), 1)
        script = scripts[0]
        self.assertIn('git -C $d config user.name "$(echo ', script)
        self.assertIn('git -C $d config user.email "$(echo ', script)
        self.assertEqual(base64.b64encode(b"Ada Lovelace").decode(), self.name64_in(script))
        self.assertEqual(base64.b64encode(b"ada@example.test").decode(), self.email64_in(script))

    def name64_in(self, script):
        return script.split('git -C $d config user.name "$(echo ')[1].split(" |")[0]

    def email64_in(self, script):
        return script.split('git -C $d config user.email "$(echo ')[1].split(" |")[0]


class BundleCarriesOnlyWhatTheNodeLacks(unittest.TestCase):
    """The whole history of topics-app (~250 MB) went to the node at every card dispatch and saturated
    the home uplink: now the bundle starts from the commit the node already has, or is skipped."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        np.ST = self.tmp
        np.known_file = lambda ip: os.path.join(self.tmp, "known")
        self.saved_run, self.saved_ssh = np.subprocess.run, np.ssh
        self.calls, self.scripts, self.node_has, self.ancestor = [], [], "", True

        def fake_run(args, **kwargs):
            self.calls.append(list(args))
            out, rc = "", 0
            if "symbolic-ref" in args:
                out = "origin/main"
            elif "rev-parse" in args:
                out = "tip\n"
            elif "merge-base" in args:
                rc = 0 if self.ancestor else 1
            elif "bundle" in args and "create" in args:
                open(args[args.index("create") + 1], "wb").close()
            return R(rc, out)

        def fake_ssh(ip, cmd, timeout=120, inp=None):
            self.scripts.append(cmd)
            if "rev-parse -q --verify" in cmd and "config user.name" not in cmd:
                return R(0, self.node_has + "\n") if self.node_has else R(1)
            return R(0)

        np.subprocess.run, np.ssh = fake_run, fake_ssh

    def tearDown(self):
        np.subprocess.run, np.ssh = self.saved_run, self.saved_ssh
        shutil.rmtree(self.tmp, ignore_errors=True)

    def go(self):
        np.sync_repo({"ip": "1.2.3.4", "server_id": "s1", "n": 1}, "https://github.com/acme/alpha", "/repo/alpha", "A", "a@example.test")
        bundles = [c for c in self.calls if "bundle" in c and "create" in c]
        return bundles, [c for c in self.calls if c[0] == "scp"], self.scripts[-1]

    def test_node_behind_gets_only_the_new_commits(self):
        self.node_has = "old"
        bundles, scps, script = self.go()
        self.assertEqual(bundles[0][-2:], ["refs/remotes/origin/main", "^old"])
        self.assertEqual(len(scps), 1)
        self.assertIn("fetch -q", script)

    def test_node_already_at_the_tip_gets_no_bundle(self):
        self.node_has = "tip"
        bundles, scps, script = self.go()
        self.assertEqual((bundles, scps), ([], []))
        self.assertNotIn("fetch -q", script)
        self.assertIn("config user.name", script, "the identity is still set")

    def test_new_node_or_rewritten_history_gets_the_whole_branch(self):
        for has, anc in (("", True), ("other", False)):
            self.calls, self.node_has, self.ancestor = [], has, anc
            bundles, _, _ = self.go()
            self.assertEqual(bundles[0][-1], "refs/remotes/origin/main")
            self.assertFalse(any(a.startswith("^") for a in bundles[0]))


class BundleNeverStays(unittest.TestCase):
    """The local bundle of sync_repo goes even when scp fails, and the ones a dead run left are swept."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        np.ST = self.tmp
        np.known_file = lambda ip: os.path.join(self.tmp, "known")
        self.saved_run = np.subprocess.run

    def tearDown(self):
        np.subprocess.run = self.saved_run
        shutil.rmtree(self.tmp, ignore_errors=True)

    def bundles(self):
        return sorted(f for f in os.listdir(self.tmp) if f.endswith(".bundle"))

    def test_a_failed_scp_leaves_no_bundle(self):
        def fake_run(args, **kwargs):
            if "bundle" in args and "create" in args:
                open(args[args.index("create") + 1], "wb").close()
            if args[0] == "scp":
                raise np.subprocess.CalledProcessError(1, args)

            class Done:
                returncode = 0
                stdout = "refs/remotes/origin/main"
                stderr = ""
            return Done()

        np.subprocess.run = fake_run
        np.ssh = lambda ip, cmd, timeout=120, inp=None: R(1)
        sl = {"ip": "1.2.3.4", "server_id": "s1", "n": 1}
        with self.assertRaises(np.subprocess.CalledProcessError):
            np.sync_repo(sl, "https://example.test/acme/alpha", "/repo/alpha", "A", "a@example.test")
        self.assertEqual(self.bundles(), [])

    def test_sweep_removes_dead_and_old_keeps_live(self):
        dead = os.path.join(self.tmp, "alpha-999999999.bundle")
        live = os.path.join(self.tmp, f"beta-{os.getppid()}.bundle")
        old_live = os.path.join(self.tmp, f"gamma-{os.getppid()}.bundle")
        other = os.path.join(self.tmp, "state.json")
        for f in (dead, live, old_live, other):
            open(f, "wb").close()
        now = os.path.getmtime(live)
        os.utime(old_live, (now - np.STALE_BUNDLE_S - 1, now - np.STALE_BUNDLE_S - 1))
        removed = np.sweep_stale_bundles(now=now)
        self.assertEqual(sorted(removed), ["alpha-999999999.bundle", f"gamma-{os.getppid()}.bundle"])
        self.assertEqual(self.bundles(), [f"beta-{os.getppid()}.bundle"])
        self.assertTrue(os.path.exists(other))


class LoadedThroughASymlink(unittest.TestCase):
    """The launchd copy is a symlink to the repo file: HERE must resolve to the repo, not to the link's folder."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_repo_paths_resolve_through_a_symlink(self):
        link = os.path.join(self.tmp, "node-pool")
        os.symlink(os.path.join(HERE, "node-pool"), link)
        loader = importlib.machinery.SourceFileLoader("node_pool_link", link)
        mod = importlib.util.module_from_spec(importlib.util.spec_from_loader("node_pool_link", loader))
        loader.exec_module(mod)
        self.assertTrue(os.path.isdir(os.path.join(mod.HERE, "..", "permanent-node")), mod.HERE)
        self.assertTrue(os.path.exists(mod.STRUMENTI), mod.STRUMENTI)


class NoLock:
    def __init__(self, name): pass
    def __enter__(self): return self
    def __exit__(self, *a): pass


class Role(unittest.TestCase):
    """Who is the primary, read from the files the server writes: only the primary manages the pool."""
    def setUp(self):
        import sqlite3
        self.tmp = tempfile.mkdtemp()
        self.saved = (np.APP_DATA, np.MAC_DB)
        np.APP_DATA, np.MAC_DB = self.tmp, os.path.join(self.tmp, "topics.db")
        self.db = sqlite3.connect(np.MAC_DB)
        self.db.execute("create table primary_state (id integer primary key, channel_device_id text, channel_machine_id text)")
        self.db.execute("insert into primary_state (id) values (1)")
        # the shape the primary switch leaves behind: the new primary is a paired row with a base_url,
        # and the rows of this computer carry hostnames that are not its current one
        self.db.execute("create table machines (id text, hostname text, base_url text)")
        self.db.execute("insert into machines values ('here', 'old-name', 'http://127.0.0.1:3401'), ('node', 'other', null)")
        self.db.commit()
        self.write("primary-local-id.json", '{"machineId": "here"}')

    def tearDown(self):
        self.db.close()
        np.APP_DATA, np.MAC_DB = self.saved
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write(self, name, body):
        with open(os.path.join(self.tmp, name), "w") as f:
            f.write(body)

    def channel(self, machine_id):
        self.db.execute("update primary_state set channel_machine_id=? where id=1", (machine_id,))
        self.db.commit()

    def test_never_chosen_without_a_channel_is_primary(self):
        self.assertEqual(np.local_role(), "primary")
        self.write("primary-state.json", '{"primaryMachineId": null, "epoch": 0}')
        self.assertEqual(np.local_role(), "primary")

    def test_never_chosen_with_a_channel_to_a_primary_is_secondary(self):
        # a server paired to a primary before any switch: an empty registry here would reap the primary's pool
        self.channel("node")
        self.assertEqual(np.local_role(), "secondary")
        self.write("primary-state.json", '{"primaryMachineId": null, "epoch": 0}')
        self.assertEqual(np.local_role(), "secondary")

    def test_db_without_roles_yet_is_the_sole_primary(self):
        self.db.execute("drop table primary_state")
        self.db.commit()
        self.assertEqual(np.local_role(), "primary")

    def test_unreadable_db_is_unknown(self):
        np.MAC_DB = os.path.join(self.tmp, "missing", "topics.db")
        self.assertEqual(np.local_role(), "unknown")

    def test_chosen_elsewhere_is_secondary_and_here_is_primary(self):
        self.write("primary-state.json", '{"primaryMachineId": "node", "epoch": 2}')
        self.assertEqual(np.local_role(), "secondary")
        self.write("primary-state.json", '{"primaryMachineId": "here", "epoch": 3}')
        self.assertEqual(np.local_role(), "primary")

    def test_the_id_comes_from_the_server_not_from_the_hostname(self):
        self.write("primary-state.json", '{"primaryMachineId": "here", "epoch": 3}')
        self.assertEqual(np.local_role(), "primary")
        os.remove(os.path.join(self.tmp, "primary-local-id.json"))
        self.assertEqual(np.local_role(), "unknown")

    def test_retired_marker_wins(self):
        self.write("primary-state.json", '{"primaryMachineId": "here", "epoch": 3}')
        self.write("primary-retired.json", '{"epoch": 3}')
        self.assertEqual(np.local_role(), "secondary")

    def test_unreadable_is_unknown(self):
        self.write("primary-state.json", "{not json")
        self.assertEqual(np.local_role(), "unknown")

    def test_node_paired_before_channel_was_recorded_is_not_an_explicit_primary(self):
        # posto 1's own shape (review T5): paired long before the 18/11 channel column existed, so
        # local_role() falls back to "primary" (no channel on record) but the systemd gate must not.
        self.assertEqual(np.local_role(), "primary")
        self.assertFalse(np.explicit_primary())
        self.assertEqual(np.handover_check(), 1)

    def test_real_handover_is_an_explicit_primary(self):
        self.write("primary-state.json", '{"primaryMachineId": "here", "epoch": 3}')
        self.assertTrue(np.explicit_primary())
        self.assertEqual(np.handover_check(), 0)

    def test_chosen_elsewhere_is_not_an_explicit_primary_here(self):
        self.write("primary-state.json", '{"primaryMachineId": "node", "epoch": 3}')
        self.assertFalse(np.explicit_primary())


class GiroOneWriter(unittest.TestCase):
    """A secondary (or a computer that cannot tell) never touches Hetzner nor a node: one writer for the pool."""
    def setUp(self):
        self.saved = {k: getattr(np, k) for k in ("local_role", "uplink_giro", "permanent_server", "pool_servers",
                                                  "sweep_stale_bundles", "Lock", "load_state", "save_state",
                                                  "run_harness_sync", "harness_targets")}
        self.calls = []
        np.sweep_stale_bundles = lambda now=None, state_dir=None: None
        np.uplink_giro = lambda role: self.calls.append(("uplink", role))
        np.permanent_server = lambda: self.calls.append("hetzner") or None
        np.pool_servers = lambda: self.calls.append("hetzner") or []
        np.Lock = NoLock
        np.load_state = lambda: {"slots": {}}
        np.save_state = lambda s: None
        np.run_harness_sync = lambda targets, force=False: None
        np.harness_targets = lambda state: []

    def tearDown(self):
        for k, v in self.saved.items():
            setattr(np, k, v)

    def test_secondary_only_keeps_its_uplink(self):
        for role in ("secondary", "unknown"):
            self.calls.clear()
            np.local_role = lambda role=role: role
            self.assertEqual(np.giro(), 0)
            self.assertEqual(self.calls, [("uplink", role)])

    def test_primary_manages_the_pool_and_closes_its_uplink(self):
        np.local_role = lambda: "primary"
        np.giro()
        self.assertEqual(self.calls[0], ("uplink", "primary"))
        self.assertIn("hetzner", self.calls)

    def test_primary_on_the_permanent_node_does_not_tunnel_to_itself(self):
        import socket
        np.local_role = lambda: "primary"
        np.permanent_server = lambda: {"name": socket.gethostname().split(".")[0], "id": 7}
        np.ensure_permanent, saved = (lambda state, fx: self.calls.append("ensure_permanent")), np.ensure_permanent
        try:
            np.giro()
        finally:
            np.ensure_permanent = saved
        self.assertNotIn("ensure_permanent", self.calls)


class FakePrimary:
    """The primary's main server as the Mac sees it through the -L: pairing, machines, slots."""
    def __init__(self, mac_pending):
        import http.server, json as j, threading
        self.machines, self.pairings, self.patches, self.mac_pending = {}, {}, [], mac_pending
        self.hold = False  # the boot hold: writes other than the pairing get 503
        outer = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a): pass

            def reply(self, code, body):
                raw = j.dumps(body).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def body(self):
                n = int(self.headers.get("Content-Length") or 0)
                return j.loads(self.rfile.read(n) or b"{}")

            def do_POST(self):
                if self.path == "/api/machines/pair":
                    b = self.body()
                    pid = f"p{len(outer.pairings) + 1}"
                    outer.pairings[pid] = {"baseUrl": b["baseUrl"], "code": f"C{pid}", "approved": False}
                    # the primary reaches the Mac's listener through the -R: a pending request appears there
                    outer.mac_pending.append({"id": f"r-{pid}", "code": f"C{pid}", "pairing": pid})
                    return self.reply(200, {"pairingId": pid, "code": f"C{pid}", "expiresInMs": 60000})
                self.reply(404, {})

            def do_GET(self):
                if self.path.startswith("/api/machines/pair/"):
                    p = outer.pairings.get(self.path.rsplit("/", 1)[1])
                    if not p:
                        return self.reply(200, {"state": "expired"})
                    if not p["approved"]:
                        return self.reply(200, {"state": "pending"})
                    mid = f"m-{self.path.rsplit('/', 1)[1]}"
                    outer.machines.setdefault(mid, {"id": mid, "baseUrl": p["baseUrl"], "status": "online"})
                    return self.reply(200, {"state": "approved", "machine": outer.machines[mid]})
                if self.path == "/api/machines":
                    return self.reply(200, {"machines": list(outer.machines.values())})
                if self.path.startswith("/api/machines/"):
                    m = outer.machines.get(self.path.rsplit("/", 1)[1])
                    return self.reply(200, m) if m else self.reply(404, {"error": "Machine not found"})
                self.reply(404, {})

            def do_PATCH(self):
                mid = self.path.rsplit("/", 1)[1]
                b = self.body()
                if outer.hold:
                    return self.reply(503, {"error": "primary hold"})
                outer.patches.append((mid, b))
                outer.machines.get(mid, {}).update(b)
                self.reply(200, outer.machines.get(mid, {}))

        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


class RealCheckout(unittest.TestCase):
    """@covers LOSSLESS-03

    The checkout the pool sends, run in a real production checkout with the real post-checkout guard and
    the real live-checkout-check: HEAD stays on main and start-prod would serve it, also behind origin/main."""

    REPO = os.path.abspath(os.path.join(HERE, "..", ".."))

    IDENT = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}

    def git(self, *args, cwd=None, env=None):
        return subprocess.run(["git", "-C", cwd or self.app, *args], capture_output=True, text=True,
                              env={**os.environ, **self.IDENT, **(env or {})})

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="np-real-", dir="/tmp")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        origin, self.app = os.path.join(self.tmp, "origin.git"), os.path.join(self.tmp, "topics-app")
        subprocess.run(["git", "init", "-q", "--bare", "-b", "main", origin], check=True)
        subprocess.run(["git", "clone", "-q", origin, self.app], check=True, capture_output=True)
        self.shas = []
        for i in range(3):
            self.git("commit", "-q", "--allow-empty", "-m", f"c{i}")
            self.shas.append(self.git("rev-parse", "HEAD").stdout.strip())
        self.git("push", "-q", "origin", "main")
        self.git("config", "topics.production", "true")
        hook = os.path.join(self.app, ".git", "hooks", "post-checkout")
        shutil.copy(os.path.join(self.REPO, "scripts", "git-hooks", "live-checkout-post-checkout"), hook)
        os.chmod(hook, 0o755)

    def sent_checkout(self, c):
        """The git part of the command the pool sends to the node for commit `c`."""
        cmds = []
        saved = {k: getattr(np, k) for k in ("ssh", "slot_busy", "mac", "log")}
        self.addCleanup(lambda: [setattr(np, k, v) for k, v in saved.items()])
        np.ssh = lambda ip, cmd, timeout=120, inp=None: (cmds.append(cmd), R(0, '{"losslessRestart":true}'))[1]
        np.slot_busy = lambda m, running_only=False: 0
        np.mac, np.log = (lambda *a, **k: None), (lambda m: None)
        np.align_permanent({"machine_id": "m1", "aligned": "old", "slots": 3}, "1.2.3.4", "1", c, 0, now=1000)
        sent = [x for x in cmds if "git checkout" in x]
        self.assertEqual(len(sent), 1, cmds)
        return re.search(r"cd topics-app && (git checkout [^&]+?) &&", sent[0]).group(1)

    def check(self):
        env = {**os.environ, "TOPICS_PRODUCTION_CHECK": "1", "TOPICS_GATE_NO_NOTIFY": "1", "HOME": self.tmp}
        return subprocess.run(["bash", os.path.join(self.REPO, "scripts", "live-checkout-check.sh"), self.app],
                              capture_output=True, text=True, env=env)

    def test_realign_to_an_older_origin_commit_stays_servable(self):
        cmd = self.sent_checkout(self.shas[1])
        r = subprocess.run(cmd, shell=True, cwd=self.app, capture_output=True, text=True,
                           env={k: v for k, v in os.environ.items() if k != "TOPICS_LIVE_CHECKOUT_OK"})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.git("symbolic-ref", "--short", "HEAD").stdout.strip(), "main")
        self.assertEqual(self.git("rev-parse", "HEAD").stdout.strip(), self.shas[1])
        c = self.check()
        self.assertEqual(c.returncode, 0, c.stdout + c.stderr)

    def test_the_old_detached_checkout_is_what_start_prod_refused(self):
        """The bench above is not vacuous: the 13/12 command leaves a checkout the check refuses."""
        self.git("checkout", "-q", self.shas[1], env={"TOPICS_LIVE_CHECKOUT_OK": "1"})
        c = self.check()
        self.assertEqual(c.returncode, 1)
        self.assertIn("HEAD staccato", c.stdout)


class SnapshotAlign(unittest.TestCase):
    """A node born from a snapshot aligns with main on the Mac commit, never a detached HEAD: start-prod
    would serve an isolated fallback with no daemon state and the pool would restart it every minute."""

    def test_snapshot_node_moves_main_to_the_mac_commit(self):
        saved = np.commit_of_mac
        self.addCleanup(setattr, np, "commit_of_mac", saved)
        np.commit_of_mac = lambda: "abc123"
        script = np.from_snapshot_user_data()
        self.assertIn("git checkout -q -B main abc123 ", script)
        self.assertNotIn("TOPICS_LIVE_CHECKOUT_OK", script)


class Uplink(unittest.TestCase):
    """The Mac as a node of the primary: outbound tunnel, paired once, reopened when it dies."""
    def setUp(self):
        import socket
        self.tmp = tempfile.mkdtemp()
        self.saved = {k: getattr(np, k) for k in ("UPLINK_CONF", "ST", "STATE", "Lock", "mac", "pid_alive", "subprocess",
                                                  "load_state", "save_state", "uplink_giro", "port_open", "http_json",
                                                  "listening_pids", "is_ssh")}
        for k in ("load_state", "save_state", "uplink_giro", "port_open", "http_json"):
            setattr(np, k, PRISTINE[k])
        np.ST = self.tmp
        np.STATE = os.path.join(self.tmp, "state.json")
        np.UPLINK_CONF = os.path.join(self.tmp, "uplink.json")
        np.Lock = NoLock
        self.mac_pending, self.approved = [], []
        self.primary = FakePrimary(self.mac_pending)

        def fake_mac(method, path, body=None, timeout=30):
            if path == "/api/auth/pair/pending":
                return {"requests": list(self.mac_pending)}
            if path == "/api/auth/pair/approve":
                req = next(q for q in self.mac_pending if q["id"] == body["requestId"])
                self.approved.append(body)
                self.primary.pairings[req["pairing"]]["approved"] = True
                self.mac_pending.remove(req)
                return {"ok": True}
            raise AssertionError(path)
        np.mac = fake_mac
        self.alive, self.spawned = set(), []
        test = self

        class Popen:
            def __init__(self, argv, **kw):
                self.pid = 1000 + len(test.spawned)
                test.spawned.append(argv)
                test.alive.add(self.pid)
            def poll(self): return None if self.pid in test.alive else 1

        class FakeSubprocess:
            DEVNULL = -3
            Popen = None
        FakeSubprocess.Popen = Popen
        np.subprocess = FakeSubprocess
        np.pid_alive = lambda pid: pid in self.alive
        np.is_ssh = lambda pid: True
        # the tunnel is the listener on the api port as long as it runs: the fake primary stands in for the -L
        self.listener = None
        np.listening_pids = lambda port: set(self.alive) if self.listener is None else {self.listener}
        # a free port for the hub: nothing listens there until a test says so
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        self.hub_port = s.getsockname()[1]
        s.close()
        self.conf = {"ssh": "primary-host", "listener_port": 3341, "node_port": 3302,
                     "api_port": self.primary.port, "api_scheme": "http", "hub_port": self.hub_port, "hub_remote_port": 4000}
        with open(np.UPLINK_CONF, "w") as f:
            json.dump(self.conf, f)

    def tearDown(self):
        self.primary.close()
        for k, v in self.saved.items():
            setattr(np, k, v)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def state(self):
        with open(np.STATE) as f:
            return json.load(f)["uplink"]

    def test_secondary_opens_the_tunnel_and_shows_up_online_on_the_primary(self):
        self.assertEqual(np.uplink_giro("secondary"), 0)
        argv = self.spawned[0]
        self.assertIn("127.0.0.1:3302:127.0.0.1:3341", argv[argv.index("-R") + 1])
        self.assertIn(f"127.0.0.1:{self.hub_port}:127.0.0.1:4000", argv)
        self.assertEqual(argv[-1], "primary-host")
        self.assertEqual(self.approved, [{"requestId": "r-p1", "role": "owner"}])
        mid = self.state()["machine_id"]
        listed = np.http_json(f"http://127.0.0.1:{self.primary.port}", "GET", "/api/machines")["machines"]
        self.assertEqual([(m["id"], m["baseUrl"], m["status"]) for m in listed], [(mid, "http://127.0.0.1:3302", "online")])
        self.assertIn((mid, {"slots": np.SLOTS_PER_NODE}), self.primary.patches)

    def test_tunnel_down_is_reopened_without_pairing_again(self):
        np.uplink_giro("secondary")
        mid = self.state()["machine_id"]
        self.alive.clear()  # the tunnel dies: laptop lid closed, network gone
        np.uplink_giro("secondary")
        self.assertEqual(len(self.spawned), 2)
        self.assertEqual(self.state()["machine_id"], mid)
        self.assertEqual(len(self.primary.pairings), 1)

    def test_a_foreign_listener_on_the_api_port_is_not_the_tunnel(self):
        np.uplink_giro("secondary")
        self.listener = 4242  # another process took the port: our ssh runs but does not hold it
        self.assertFalse(np.uplink_alive(self.state(), self.conf))
        np.uplink_giro("secondary")
        self.assertEqual(len(self.spawned), 2)  # reopened instead of trusting the impostor

    def test_default_api_port_is_outside_the_preview_pool(self):
        self.assertFalse(3400 <= np.UPLINK_DEFAULTS["api_port"] <= 3450)

    def test_alive_tunnel_is_left_alone(self):
        np.uplink_giro("secondary")
        np.uplink_giro("secondary")
        self.assertEqual(len(self.spawned), 1)

    def test_primary_that_forgot_this_computer_pairs_it_again(self):
        np.uplink_giro("secondary")
        self.primary.machines.clear()
        np.uplink_giro("secondary")
        self.assertEqual(len(self.primary.pairings), 2)
        self.assertNotEqual(self.state()["machine_id"], "m-p1")

    def test_busy_local_hub_port_opens_without_the_hub_then_adds_it(self):
        import socket
        busy = socket.socket()
        busy.bind(("127.0.0.1", self.hub_port))
        busy.listen(16)
        try:
            np.uplink_giro("secondary")
        finally:
            busy.close()
        self.assertNotIn(f"127.0.0.1:{self.hub_port}:127.0.0.1:4000", self.spawned[0])
        self.assertFalse(self.state()["hub"])
        np.uplink_giro("secondary")  # the local hub is gone: the tunnel comes back with it
        self.assertIn(f"127.0.0.1:{self.hub_port}:127.0.0.1:4000", self.spawned[1])

    def test_becoming_primary_closes_the_tunnel(self):
        np.uplink_giro("secondary")
        killed = []
        saved_kill = np.os.kill
        np.os.kill = lambda pid, sig: killed.append(pid)
        try:
            np.uplink_giro("primary")
        finally:
            np.os.kill = saved_kill
        self.assertEqual(killed, [1000])
        self.assertNotIn("pid", self.state())

    def write_conf(self, **kw):
        with open(np.UPLINK_CONF, "w") as f:
            json.dump({**self.conf, **kw}, f)

    def test_default_node_port_is_outside_the_agent_browser_and_previews(self):
        conf = {k: v for k, v in self.conf.items() if k != "node_port"}
        with open(np.UPLINK_CONF, "w") as f:
            json.dump(conf, f)
        np.uplink_giro("secondary")
        argv = self.spawned[0]
        self.assertTrue(argv[argv.index("-R") + 1].startswith("127.0.0.1:3300:"))

    def test_slots_zero_is_sent_as_zero(self):
        self.write_conf(slots=0)
        np.uplink_giro("secondary")
        mid = self.state()["machine_id"]
        self.assertIn((mid, {"slots": 0}), self.primary.patches)

    def test_patches_refused_by_the_boot_hold_are_sent_again_without_pairing_again(self):
        self.write_conf(slots=0, name="laptop")
        self.primary.hold = True
        with self.assertRaises(Exception):
            np.uplink_giro("secondary")
        mid = self.state()["machine_id"]
        self.assertEqual(self.primary.patches, [])
        self.primary.hold = False
        np.uplink_giro("secondary")
        self.assertEqual(len(self.primary.pairings), 1)
        self.assertEqual(self.primary.machines[mid]["slots"], 0)
        self.assertEqual(self.primary.machines[mid]["name"], "laptop")

    def test_no_config_is_off(self):
        os.remove(np.UPLINK_CONF)
        self.assertEqual(np.uplink_giro("secondary"), 0)
        self.assertEqual(self.spawned, [])


class ListeningPids(unittest.TestCase):
    def test_finds_the_process_holding_a_loopback_port(self):
        import shutil as sh, socket
        if not (sh.which("lsof") or sh.which("ss")):
            self.skipTest("neither lsof nor ss here")
        srv = socket.socket()
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        try:
            self.assertIn(os.getpid(), np.listening_pids(srv.getsockname()[1]))
        finally:
            srv.close()


class HcloudToken(unittest.TestCase):
    """Without a Keychain the Hetzner token comes from the secret store, through stdout, never argv."""
    def setUp(self):
        self.saved = (np.subprocess, np.sys.platform, os.environ.pop("HCLOUD_TOKEN", None))
        np._TOKEN.clear()
        self.runs = []
        test = self

        class FakeSubprocess:
            TimeoutExpired = TimeoutError
            @staticmethod
            def run(argv, **kw):
                test.runs.append(argv)
                class Done: stdout = "tok-from-store\n" if argv[0] == np.BUN else ""
                return Done()
        np.subprocess = FakeSubprocess
        np.sys.platform = "linux"

    def tearDown(self):
        np.subprocess, np.sys.platform, env = self.saved
        if env is not None:
            os.environ["HCLOUD_TOKEN"] = env
        np._TOKEN.clear()

    def test_linux_reads_the_store_once(self):
        self.assertEqual(np.token(), "tok-from-store")
        self.assertEqual(np.token(), "tok-from-store")
        self.assertEqual(len(self.runs), 1)
        self.assertEqual(self.runs[0][1:], [os.path.join(np.APP_DIR, "scripts/secret-read.ts"), np.HCLOUD_SECRET])
        self.assertNotIn("security", self.runs[0])


if __name__ == "__main__":
    unittest.main()
