"""Bench for the permanent-node drain: fake DB (slot_busy) and fake ssh. Run: python3 deploy/cloud-node/test_node_pool.py

@covers WORKTREE-STD-12 (BundleNeverStays)
"""
import atexit, base64, importlib.machinery, importlib.util, json, os, re, shutil, ssl, subprocess, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
_LOG_DIR = tempfile.mkdtemp(prefix="np-log-")
atexit.register(shutil.rmtree, _LOG_DIR, True)
os.environ["NODE_POOL_LOG"] = os.path.join(_LOG_DIR, "node-pool-test.log")
loader = importlib.machinery.SourceFileLoader("node_pool", os.path.join(HERE, "node-pool"))
np = importlib.util.module_from_spec(importlib.util.spec_from_loader("node_pool", loader))
loader.exec_module(np)
# Other benches swap module functions and keep them: the uplink bench starts from the real ones
PRISTINE = dict(vars(np))


class R:
    def __init__(self, rc, out="", err=""): self.returncode, self.stdout, self.stderr = rc, out, err


class Clock:
    """`time` for node-pool with a clock the test moves; everything else is the real module."""
    def __init__(self, t): self.t = t
    def time(self): return self.t
    def __getattr__(self, name):
        import time
        return getattr(time, name)


class Realign(unittest.TestCase):
    """The node never loses slots to a realign: it restarts at zero turns, or at once when lossless."""
    def setUp(self):
        self.busy, self.lossless, self.ssh_rc, self.cmds, self.patches = 1, False, 0, [], []
        np.slot_busy = lambda m, running_only=False, with_queued=False: self.busy
        np.queued_on_paused_boards = lambda machine_id: 0
        def fake_ssh(ip, cmd, timeout=120, inp=None):
            self.cmds.append(cmd)
            if np.QUEUE_SEP in cmd:
                # no mark, nothing queued on the node, nothing in flight either
                return R(self.ssh_rc, f"{np.QUEUE_SEP}\n{np.QUEUE_RUNNING_SEP}\n0\n")
            if "healthz" in cmd:
                return R(0, '{"losslessRestart":%s}' % ("true" if self.lossless else "false"))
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
        self.run_at(1000)
        self.assertEqual(len(self.restarts()), 1)
        self.assertEqual(self.patches, [])

    def test_failed_realign_marks_failed_and_does_not_retry(self):
        self.busy, self.ssh_rc = 0, 1
        self.run_at(1000)
        self.assertEqual(self.sl["align_failed"], "new")
        n = len(self.cmds)
        self.run_at(1060)
        # the end of a hold reads the node's mark at every lap (it may be all that is left of a pause)
        self.assertEqual([c for c in self.cmds[n:] if c != np.read_mark()], [], "no retry on the same commit")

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


MARK_NAME = "node-pool-queue-held"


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
        self.bundle_from = None           # what a bundle on the node would bring
        self.refuse_bundle = False
        self.dropin_unwritable = False
        self.queue = []                   # (board, card): cards the node already has and starts by itself
        self.started = []                 # (board, card): cards of that queue in flight on the node
        self.resting = set()              # cards of `started` whose chip says `needs_input` or `waiting`: no turn
        self.paused = set()               # boards whose starts the node holds (`dispatchPaused`)
        self.mark = set()                 # the pool's list of the boards it paused, a file on the node
        self.cut = []                     # cards in flight when a server that is not lossless restarted
        self.probe_rc = 0                 # exit of the read of the node's queue
        self.refuse_pause = self.refuse_resume = self.refuse_mark = False
        self.restart_rc = 0               # exit of `systemctl restart topics.service`
        self.api_down = False             # the node's server does not answer (curl cannot connect)

    def running_count(self):
        import sqlite3
        db = sqlite3.connect(":memory:")
        db.execute("create table tasks (project_id text, status text, claude_task_id text, dispatch_state text)")
        db.executemany("insert into tasks values (?, 'in_progress', ?, ?)",
                       [(b, f"node-run:{c}", "needs_input" if c in self.resting else None) for b, c in self.started])
        db.executemany("insert into tasks values (?, 'todo', ?, null)", [(b, f"node-run:{c}") for b, c in self.queue])
        try:
            return db.execute(np.QUEUE_RUNNING_SQL).fetchone()[0]
        finally:
            db.close()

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
        if not self.server_has_bridge:
            self.cut += [c for _, c in self.started if c not in self.resting]
        self.restarts += 1
        self.server_has_bridge = "TOPICS_AI_BRIDGE=1" in (self.dropin() or "")

    def ssh(self, ip, cmd, timeout=120, inp=None):
        mark = "".join(b + "\n" for b in sorted(self.mark))
        if MARK_NAME in cmd and "sort -u" in cmd:
            if self.refuse_mark:
                return R(1, "", "No space left on device")
            self.mark |= set(re.search(r"printf '%s\\n' ([^>]+) >>", cmd).group(1).split())
            return R(0)
        if "claude_task_id like" in cmd:
            if self.probe_rc:
                return R(self.probe_rc, "", "python3: not found")
            # as QUEUE_BOARDS_SQL: the boards of the unfinished node cards, minus the paused ones
            probe = "".join(b + "\n" for b in sorted({b for b, _ in self.queue + self.started} - self.paused))
            sep = getattr(np, "QUEUE_SEP", None)
            out = mark + sep + "\n" + probe if sep and sep in cmd else probe
            # QUEUE_RUNNING_SQL itself, run on a copy of the node's in-flight cards: the fake derives the
            # count from the real query instead of restating it (a resting card must not count)
            rsep = getattr(np, "QUEUE_RUNNING_SEP", None)
            if rsep and rsep in cmd:
                out += rsep + "\n" + str(self.running_count()) + "\n"
            return R(0, out)
        if MARK_NAME in cmd and cmd.startswith("rm -f"):
            self.mark.clear()
            return R(0)
        if MARK_NAME in cmd and "cat" in cmd:
            return R(0, mark)
        if self.api_down and ("dispatchPaused" in cmd or "healthz" in cmd):
            return R(7, "", "curl: (7) Failed to connect")
        m = re.search(r"/api/boards/([^/ ]+)/settings", cmd)
        if m and "dispatchPaused" in cmd:
            on = re.search(r'dispatchPaused\\":(true|false)', cmd).group(1) == "true"
            if (on and self.refuse_pause) or (not on and self.refuse_resume):
                return R(0, '{"error":"unauthorized"}')
            (self.paused.add if on else self.paused.discard)(m.group(1))
            return R(0, '{"projectId":"%s","dispatchPaused":%s}' % (m.group(1), "true" if on else "false"))
        if "healthz" in cmd:
            return R(0, '{"losslessRestart":%s}' % ("true" if self.server_has_bridge else "false"))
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
        if ".bundle" in cmd and "git fetch" in cmd:
            if self.refuse_bundle:
                return R(1, "", "fatal: bad bundle")
            self.commits.add(self.bundle_from)
            return R(0)
        m = re.search(r"cat-file -e (\w+)", cmd)
        if m:
            # origin brings nothing the node does not already have
            return R(0 if m.group(1) in self.commits else 1)
        m = re.search(r"git checkout -q (\w+)", cmd)
        if m:
            c = m.group(1)
            rc = 0 if c in self.commits else 128
            self.checkouts.append((c, rc))
            if rc:
                return R(rc, "", "fatal: unable to read tree")
            self.head = c
            if "systemctl restart" in cmd:
                self._restart()
            return R(0)
        if "systemctl restart" in cmd:
            if self.restart_rc:
                return R(self.restart_rc, "", "Job for topics.service failed")
            self._restart()
            return R(0)
        return R(0)


class LosslessRealign(unittest.TestCase):
    """@covers LOSSLESS-03

    The pool makes the node's restart lossless before trusting it, carries the Mac commit to the node
    even when it is only on the Mac, and realigns at full seats once the node is lossless."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="np-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.node = FakeNode(self.tmp)
        self.mac_commit, self.running = "mac1", 0
        self.patches, self.scp, self.logs, self.bundles_made = [], [], [], []
        self.saved = {k: getattr(np, k) for k in ("ssh", "mac", "slot_busy", "queued_on_paused_boards",
                                                  "commit_of_mac", "tunnel_alive", "save_state", "log", "ST", "APP_DIR")}
        self.saved_run = np.subprocess.run
        np.ssh = self.node.ssh
        np.mac = lambda method, path, body=None, timeout=30: self.patches.append(body["slots"])
        self.seen = set()   # cards started on the node that the Mac's poll already reads as turns
        np.slot_busy = self.mac_count
        np.queued_on_paused_boards = lambda machine_id: 0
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

    def mac_count(self, machine_id, running_only=False, with_queued=False):
        """slot_busy as the Mac's database answers it: a card started on the node reads `queued` until the
        poll (`mac_polls`), then counts as a turn; `queued` counts only for the tray or with `with_queued`."""
        n = self.node
        unseen = [c for _, c in n.started if c not in self.seen]
        count = self.running + len([c for _, c in n.started if c not in n.resting]) - len(
            [c for c in unseen if c not in n.resting])
        if with_queued or not running_only:
            count += len(n.queue) + len(unseen)
        return count

    def fake_run(self, args, **kwargs):
        out = ""
        if args[0] == "git" and "bundle" in args and "create" in args:
            open(args[args.index("create") + 1], "wb").close()
            self.bundles_made.append(args[-1])
        elif args[0] == "git" and "rev-parse" in args:
            out = self.mac_commit + "\n"
        elif args[0] == "scp":
            self.scp.append(args)
        return type("Done", (), {"returncode": 0, "stdout": out, "stderr": ""})()

    def lap(self):
        np.ensure_permanent(self.state, self.fx)
        return self.state["slots"]["1"]

    def test_todays_node_catches_up_to_a_commit_only_the_mac_has_and_then_never_loses_seats(self):
        """No bridge in the server, control-group unit, 2 turns, the Mac commit not on origin: the 13-hour case."""
        n, self.running = self.node, 2
        n.bundle_from = "mac1"
        self.lap()
        self.assertEqual(n.head, "old", "turns in flight on a node that is not lossless yet: no restart")
        self.assertEqual(self.patches, [0], "no new cards: seats closed, the turns in flight finish")
        self.running = 1
        self.lap()
        self.assertEqual(n.head, "old")
        self.running = 0
        sl = self.lap()
        self.assertEqual(n.head, "mac1", "reaches the Mac commit as soon as the turns of that moment are over")
        self.assertEqual([rc for _, rc in n.checkouts], [0], "no exit 128: the commit came in a bundle")
        self.assertEqual(sl["aligned"], "mac1")
        self.assertEqual(self.patches, [0, self.slots], "closed while waiting, full seats back right after the restart")
        seats_moves = len(self.patches)
        # from here the node is lossless: a second commit, 2 turns in flight, realigns at once
        self.mac_commit, n.bundle_from, self.running = "mac2", "mac2", 2
        self.lap()
        self.assertEqual(n.head, "mac2")
        self.assertEqual(len(self.patches), seats_moves, "seats do not move: lossless realign with turns in flight")
        self.assertEqual(n.restarts, 2)
        self.assertEqual(n.reloads, 1, "the drop-in was written once")

    def test_dropin_that_is_already_right_is_not_reloaded(self):
        self.node.server_has_bridge, self.node.bundle_from = True, "mac1"
        self.lap()
        self.assertIn("KillMode=process", self.node.dropin())
        self.assertIn("Environment=TOPICS_AI_BRIDGE=1", self.node.dropin())
        self.assertEqual(self.node.reloads, 1)
        self.lap()
        self.lap()
        self.assertEqual(self.node.reloads, 1, "no daemon-reload while the file is unchanged")

    def test_commit_missing_on_origin_comes_in_a_bundle_and_the_bundle_goes(self):
        self.node.bundle_from = "mac1"
        self.node.server_has_bridge, self.node.killmode = True, "process"
        self.lap()
        self.assertEqual(self.node.head, "mac1")
        self.assertEqual([rc for _, rc in self.node.checkouts], [0])
        self.assertEqual(len(self.scp), 1)
        self.assertEqual([f for f in os.listdir(self.tmp) if f.endswith(np.BUNDLE_SUFFIX)], [], "the local bundle is removed")

    def test_commit_already_on_the_node_ships_nothing(self):
        self.node.commits.add("mac1")
        self.node.server_has_bridge, self.node.killmode = True, "process"
        self.lap()
        self.assertEqual(self.node.head, "mac1")
        self.assertEqual(self.scp, [])

    def test_a_failure_keeps_the_last_stderr_and_the_time_behind(self):
        self.node.server_has_bridge, self.node.refuse_bundle = True, True
        self.state["slots"]["1"]["behind_since"] = 500
        sl = self.lap()
        self.assertEqual(sl["align_failed"], "mac1")
        self.assertIn("bad bundle", sl["align_error"])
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

    def settle(self, s):
        saved = np.QUEUE_SETTLE_S
        np.QUEUE_SETTLE_S = s
        self.addCleanup(setattr, np, "QUEUE_SETTLE_S", saved)

    def clock(self, t):
        """node-pool's clock in the test's hands: laps that are seconds apart, not microseconds."""
        saved = np.time
        np.time = Clock(t)
        self.addCleanup(setattr, np, "time", saved)
        return np.time

    def node_tick(self, seats=2):
        """The node's own dispatcher: a free seat of its own takes the next queued card of a board not paused.
        The Mac still reads that card `queued` until its next poll (`mac_polls`)."""
        n = self.node
        while self.running + len(n.started) < seats:
            nxt = next((x for x in n.queue if x[0] not in n.paused), None)
            if nxt is None:
                return
            n.queue.remove(nxt)
            n.started.append(nxt)

    def mac_polls(self):
        self.seen |= {c for _, c in self.node.started}

    def turn_ends(self, card):
        self.node.started = [x for x in self.node.started if x[1] != card]
        self.seen.discard(card)

    def test_the_nodes_own_queue_waits_for_the_restart_and_starts_after_it(self):
        """29/11: the seats at 0 stop the Mac only. The node started a card of its own queue the minute its
        last turn ended, then the next, and stayed behind the Mac for hours. The hold pauses the boards of
        that queue: the restart comes at zero turns, and the queue starts after it."""
        n = self.node
        n.commits.add("mac1")
        n.queue = [("b1", "q1"), ("b2", "q2"), ("b1", "q3")]
        self.settle(0)
        self.running = 1
        sl = self.lap()
        self.assertTrue(sl.get("lossless_pending"))
        self.assertEqual(n.paused, {"b1", "b2"}, "the boards of the queue are held with the seats")
        self.assertEqual(n.mark, {"b1", "b2"}, "and written down on the node")
        self.running = 0   # the last turn ends between two laps
        laps = 1
        while not n.restarts and laps < 6:
            self.node_tick()
            sl = self.lap()
            laps += 1
        self.assertEqual(n.restarts, 1, "the node drained and restarted")
        self.assertLessEqual(laps, 2)
        self.assertEqual(len(n.queue), 3, "no card of its queue started before the restart")
        self.assertEqual(sl["aligned"], "mac1")
        self.assertEqual(n.paused, set(), "the queue starts again after the restart")
        self.assertEqual(n.mark, set(), "and the mark goes")
        self.assertEqual(sl["slots"], self.slots, "and the seats are back")
        self.assertNotIn("queue_paused_at", sl)
        self.node_tick()
        self.assertEqual(len(n.queue), 1, "the node takes its queue again")

    def test_a_card_waiting_for_a_person_on_the_node_does_not_hold_the_restart(self):
        """Review of the night of 30/11: a node card in progress whose chip says `needs_input` has no turn in
        flight. Counted as running, it kept `hold_node_queue` false at every lap: the node stayed at 0 seats
        with its queue paused until a person answered (the 21/11 defect `slot_busy` already excludes)."""
        n = self.node
        n.commits.add("mac1")
        n.queue = [("b1", "q1")]
        n.started = [("b2", "ask")]
        n.resting = {"ask"}
        self.mac_polls()
        self.settle(0)
        laps = 0
        while not n.restarts and laps < 6:
            sl = self.lap()
            laps += 1
        self.assertEqual(n.restarts, 1, "the resting card does not keep the node from restarting")
        self.assertLessEqual(laps, 3)
        self.assertEqual(n.cut, [], "and nothing in flight is cut")
        self.assertEqual(n.paused, set(), "the queue starts again after the restart")
        self.assertEqual(sl["slots"], self.slots)

    def test_the_mark_is_on_the_node_before_the_first_pause(self):
        """A crash right after a pause must still find that board: the mark is written first."""
        n, order = self.node, []
        n.queue = [("b1", "q1")]
        inner = n.ssh

        def ssh(ip, cmd, timeout=120, inp=None):
            if "dispatchPaused" in cmd:
                order.append(("pause", set(n.mark)))
            return inner(ip, cmd, timeout, inp)
        np.ssh = ssh
        self.running = 1
        self.lap()
        self.assertEqual(order, [("pause", {"b1"})])

    def test_the_restart_waits_for_the_mac_to_see_the_paused_queue(self):
        """A card that started just before the pause reads `queued` on the Mac until its next poll: the
        restart trusts the count of turns only once the pause is older than QUEUE_SETTLE_S."""
        n = self.node
        n.commits.add("mac1")
        n.queue = [("b1", "q1")]
        t = self.clock(1000)
        self.running = 0
        sl = self.lap()
        self.assertEqual(n.paused, {"b1"})
        self.assertEqual(n.restarts, 0, "not in the lap of the pause")
        t.t += np.QUEUE_SETTLE_S - 1
        self.lap()
        self.assertEqual(n.restarts, 0, "nor before the pause is QUEUE_SETTLE_S old")
        t.t += 1
        sl = self.lap()
        self.assertEqual(n.restarts, 1)
        self.assertEqual(n.paused, set())

    def test_the_clock_starts_at_the_pause_that_worked_not_at_the_probe(self):
        """Point 2 of the review of #1927: the first pause fails, the next lap's works. The probe of the first
        lap must not count: the restart waits QUEUE_SETTLE_S from the pause that held."""
        n = self.node
        self.mac_commit = "old"   # aligned: only the adoption restart is left
        n.queue, n.refuse_pause = [("b1", "q1")], True
        t = self.clock(1000)
        self.running = 0
        self.lap()
        self.assertEqual(n.paused, set(), "refused")
        n.refuse_pause = False
        t.t += 40
        self.lap()
        self.assertEqual(n.paused, {"b1"})
        self.assertEqual(n.restarts, 0, "not in the lap of the pause, 40 s after the probe")
        t.t += 15
        self.lap()
        self.assertEqual(n.restarts, 0, "15 s after the pause")
        t.t += 20
        self.lap()
        self.assertEqual(n.restarts, 1, "35 s after the pause")
        self.assertEqual(n.paused, set())

    def test_a_card_that_starts_while_the_pause_fails_is_never_cut(self):
        """Point 2 of the review of #1927, the turn: the pause fails on the network, the node's queue starts a
        card the Mac still reads `queued`, the pause works at the next lap. No restart in that lap: at the
        next one the Mac counts the card as a turn and the restart waits for it."""
        n = self.node
        self.mac_commit = "old"
        n.queue, n.refuse_pause = [("b1", "q1"), ("b1", "q2")], True
        self.settle(0)
        self.running = 0
        self.lap()
        self.node_tick(seats=1)   # q1 starts on the node; the Mac still reads it queued
        n.refuse_pause = False
        self.lap()
        self.assertEqual(n.restarts, 0, "never in the lap the pause took")
        self.mac_polls()
        self.lap()
        self.assertEqual(n.restarts, 0, "q1 is a turn now")
        self.turn_ends("q1")
        self.lap()
        self.assertEqual(n.restarts, 1)
        self.assertEqual(n.cut, [], "no turn was cut")
        self.assertEqual(n.paused, set())
        self.assertEqual([c for _, c in n.queue], ["q2"], "q2 waited for the restart")

    def test_a_pause_the_node_refuses_holds_the_restart_and_is_retried(self):
        n = self.node
        n.commits.add("mac1")
        n.queue, n.refuse_pause = [("b1", "q1")], True
        self.settle(0)
        self.running = 0
        sl = self.lap()
        self.assertEqual(n.restarts, 0, "a queue that can still start keeps the restart back")
        self.assertTrue(sl.get("capped"))
        n.refuse_pause = False
        self.lap()
        self.assertEqual(n.paused, {"b1"})
        self.lap()
        self.assertEqual(n.restarts, 1)
        self.assertEqual(n.paused, set())

    def test_a_mark_that_cannot_be_written_pauses_nothing_and_holds_the_restart(self):
        """No pause the pool could not find again: the mark first, or nothing."""
        n = self.node
        n.commits.add("mac1")
        n.queue, n.refuse_mark = [("b1", "q1")], True
        self.settle(0)
        self.running = 0
        self.lap()
        self.assertEqual((n.paused, n.restarts), (set(), 0))
        n.refuse_mark = False
        self.lap()
        self.lap()
        self.assertEqual(n.restarts, 1)
        self.assertEqual((n.paused, n.mark), (set(), set()))

    def test_a_queue_that_cannot_be_read_leaves_it_to_the_cards_the_mac_sees_queued(self):
        """Point 3 of the review of #1927: with the probe failed nothing is paused and the clock never starts,
        so a card the Mac reads `queued` counts as a turn again (the rule before the hold): here one started
        on the node a moment ago. The restart waits for it."""
        n = self.node
        self.mac_commit = "old"
        n.queue, n.probe_rc = [("b1", "q1")], 127
        self.settle(0)
        self.running = 0
        self.node_tick(seats=1)
        self.lap()
        self.assertEqual(n.restarts, 0, "a card the Mac reads queued holds the restart while the queue is unknown")
        self.assertTrue(any("coda del nodo non letta" in m for m in self.logs))
        self.mac_polls()
        self.lap()
        self.assertEqual(n.restarts, 0)
        self.turn_ends("q1")
        self.lap()
        self.assertEqual(n.restarts, 1, "an unreadable queue never holds the node for ever: nothing queued, it restarts")
        self.assertEqual(n.cut, [])

    def test_a_resume_the_node_refuses_is_retried_until_the_queue_runs(self):
        """The worst end of a hold is a node paused for ever: the resume is retried at every lap."""
        n = self.node
        n.commits.add("mac1")
        n.queue, n.refuse_resume = [("b1", "q1")], True
        self.settle(0)
        self.running = 0
        self.lap()
        sl = self.lap()
        self.assertEqual(n.restarts, 1)
        self.assertEqual(n.paused, {"b1"}, "refused once")
        self.assertEqual(sl["slots"], self.slots, "the seats come back anyway")
        n.refuse_resume = False
        sl = self.lap()
        self.assertEqual(n.paused, set())
        self.assertEqual(n.mark, set())

    # A pause nobody lifts is the defect this hold must never become (28/11: a queue turned off by the
    # usage brake stayed off for three hours and nobody saw it). Every way the hold can end, it ends running.

    def lose_the_state(self, how):
        """What is left of slot 1 after each of the three ways of point 1 of the review of #1927. The hook
        writes back the copy it read before this lap; `delete` keeps n and machine_id and the next lap fetches
        the rest; a new primary knows the node and nothing of its holds."""
        sl = self.state["slots"]["1"]
        if how == "hook":
            self.state["slots"]["1"] = dict(self.before_lap)
        else:
            self.state["slots"]["1"] = {k: sl[k] for k in ("n", "server_id", "ready", "machine_id")}

    def test_a_hold_whose_state_is_lost_still_resumes_every_board_it_paused(self):
        """Point 1 of the review of #1927: the probe never names a paused board again, so a pause known only
        to the Mac's state would stay on for ever once that state is gone."""
        for how in ("hook", "delete", "new primary"):
            with self.subTest(how):
                self.node = n = FakeNode(tempfile.mkdtemp(prefix="np-", dir=self.tmp), commits=("old", "mac1"))
                n.real_run = self.saved_run   # made after setUp swapped subprocess.run: the drop-in runs in real bash
                np.ssh = n.ssh
                self.state = {"slots": {"1": {"n": 1, "server_id": 7, "ready": True, "machine_id": "m1", "slots": self.slots, "aligned": "old"}}}
                n.queue = [("b1", "q1"), ("b2", "q2")]
                self.settle(0)
                self.running = 1
                self.before_lap = dict(self.state["slots"]["1"])
                self.lap()
                self.assertEqual(n.paused, {"b1", "b2"})
                self.lose_the_state(how)
                self.running = 0
                for _ in range(5):
                    self.lap()
                self.assertEqual(n.restarts, 1)
                self.assertEqual(n.paused, set(), f"{how}: every board the pool paused runs again")
                self.assertEqual(n.mark, set())
                self.assertEqual(n.cut, [])

    def test_a_state_lost_after_the_restart_still_resumes_the_queue(self):
        """The review's own case: the restart is done, the resume refused once, then the state is lost."""
        n = self.node
        n.commits.add("mac1")
        n.queue, n.refuse_resume = [("b1", "q1")], True
        self.settle(0)
        self.running = 0
        self.lap()
        self.lap()
        self.assertEqual((n.restarts, n.paused), (1, {"b1"}))
        self.before_lap = dict(self.state["slots"]["1"])
        self.lose_the_state("new primary")
        n.refuse_resume = False
        for _ in range(5):
            self.lap()
        self.assertEqual(n.paused, set(), "b1 runs again")
        self.assertEqual(n.cut, [], "a realign again for the lost `aligned` is lossless by now")

    def test_an_adoption_restart_that_fails_gives_the_queue_back(self):
        n = self.node
        self.mac_commit = "old"   # aligned already: only the adoption restart is left
        n.queue, n.restart_rc = [("b1", "q1")], 1
        self.settle(0)
        self.running = 0
        self.lap()
        sl = self.lap()
        self.assertEqual(n.restarts, 0, "the restart failed")
        self.assertEqual(n.paused, set(), "a restart that fails does not leave the queue paused")
        self.assertEqual(sl["slots"], self.slots, "nor the seats closed")
        self.assertEqual(n.mark, set())
        n.restart_rc = 0
        for _ in range(3):
            sl = self.lap()
        self.assertEqual(n.restarts, 1, "the adoption is tried again")
        self.assertEqual(n.paused, set())
        self.assertEqual(sl["slots"], self.slots)
        self.assertNotIn("lossless_pending", sl)

    def test_a_realign_restart_that_fails_gives_the_queue_back_and_does_not_pause_it_again(self):
        n = self.node
        n.commits.add("mac1")
        n.queue, n.restart_rc = [("b1", "q1")], 1
        self.settle(0)
        self.running = 0
        self.lap()
        sl = self.lap()
        self.assertEqual(sl.get("align_failed"), "mac1")
        self.assertEqual(n.paused, set(), "the failed realign ends the hold")
        self.assertEqual(sl["slots"], self.slots)
        pauses = []
        inner = n.ssh
        np.ssh = lambda ip, cmd, timeout=120, inp=None: (pauses.append(cmd) if "dispatchPaused\\\":true" in cmd else None) or inner(ip, cmd, timeout, inp)
        self.lap()
        self.assertEqual(pauses, [], "a commit that failed is not retried, so its queue is not paused again")
        self.assertEqual(n.paused, set())

    def test_a_pool_that_dies_right_after_a_pause_resumes_that_board_from_its_state(self):
        """The pool dies between the first pause and its next write. The board it paused is paused on the
        node, so a new probe would no longer name it: only the mark brings it back."""
        n = self.node
        n.commits.add("mac1")
        n.queue = [("b1", "q1"), ("b2", "q2")]
        self.settle(0)
        disk = {}
        np.save_state = lambda s: disk.update(json.loads(json.dumps(s)))
        inner = n.ssh

        class Killed(Exception):
            pass

        def dies_after_the_first_pause(ip, cmd, timeout=120, inp=None):
            r = inner(ip, cmd, timeout, inp)
            if "dispatchPaused" in cmd:
                raise Killed()
            return r
        np.ssh = dies_after_the_first_pause
        self.running = 1
        with self.assertRaises(Killed):
            self.lap()
        self.assertEqual(n.paused, {"b1"}, "killed with one board paused")
        np.ssh = inner
        self.state = json.loads(json.dumps(disk))   # a new pool, from its file
        self.lap()
        self.assertEqual(n.paused, {"b1", "b2"}, "the hold goes on")
        self.running = 0
        for _ in range(2):
            sl = self.lap()
        self.assertEqual(n.restarts, 1)
        self.assertEqual(n.paused, set(), "the board paused by the pool that died starts again")
        self.assertEqual(sl["slots"], self.slots)

    def test_a_node_server_still_down_after_the_restart_gets_its_queue_back_when_it_answers(self):
        """The pause is in the node's database, so it outlives the restart; the new server answers later."""
        n = self.node
        n.commits.add("mac1")
        n.queue = [("b1", "q1")]
        self.settle(0)
        restart = n._restart

        def restart_and_stay_down():
            restart()
            n.api_down = True
        n._restart = restart_and_stay_down
        self.running = 0
        self.lap()
        sl = self.lap()
        self.assertEqual(n.restarts, 1)
        self.assertEqual(n.paused, {"b1"}, "the resume did not reach a server that is not up yet")
        self.assertEqual(sl["slots"], self.slots, "the seats come back anyway")
        self.lap()
        self.assertEqual(n.paused, {"b1"})
        n.api_down = False
        sl = self.lap()
        self.assertEqual(n.paused, set(), "resumed as soon as the server answers")
        self.assertEqual(n.mark, set())

    def test_a_node_server_that_restarts_by_itself_during_the_hold_gives_the_queue_back(self):
        """A crash brought back by systemd, or a restart made by someone else, loads the drop-in: the
        adoption is done, and the pool ends the hold without a restart of its own."""
        n = self.node
        self.mac_commit = "old"
        n.queue = [("b1", "q1")]
        self.settle(0)
        self.running = 1
        sl = self.lap()
        self.assertTrue(sl.get("lossless_pending"))
        self.assertEqual(n.paused, {"b1"})
        n._restart()
        sl = self.lap()
        self.assertEqual(n.restarts, 1, "no second restart from the pool")
        self.assertEqual(n.paused, set())
        self.assertEqual(sl["slots"], self.slots)
        self.assertNotIn("lossless_pending", sl)

    def test_a_corrupt_mark_entry_does_not_keep_clearing_a_persons_later_pause(self):
        """Point 2 of the review of #1927: an invalid board name in the node's mark (`BOARD_ID` would
        never have let it in, but a mark can only have been corrupted some other way) must not keep a
        valid entry from clearing, nor keep overriding a pause a person sets after this hold is over:
        `release_hold` runs at every lap, corrupt mark or not."""
        n = self.node
        n.commits.add("mac1")
        n.queue = [("b1", "q1")]
        self.settle(0)
        self.running = 0
        self.lap()
        self.assertEqual(n.paused, {"b1"})
        n.mark.add("bad;x")
        self.lap()
        self.assertEqual(n.restarts, 1)
        self.assertEqual(n.paused, set(), "b1 resumed despite the corrupt entry")
        self.assertEqual(n.mark, set(), "a corrupt entry does not keep the mark alive for ever")
        n.paused.add("b1")   # a person pauses it again, long after this hold ended
        for _ in range(3):
            self.lap()
        self.assertEqual(n.paused, {"b1"}, "the pool never touches a pause its own hold never asked for")

    def test_a_card_in_flight_on_the_node_holds_the_restart_even_if_the_macs_poll_never_runs(self):
        """Point 3 of the review of #1927: the Mac's poll is stalled (tunnel or Mac server down), so q1
        never leaves `queued` there. The fixed QUEUE_SETTLE_S clock alone would trust the pause is old
        enough and cut it; the probe read straight off the node at every lap must hold the restart
        instead, with no Mac poll involved at all."""
        n = self.node
        n.commits.add("mac1")
        n.queue = [("b1", "q1")]
        self.settle(0)
        self.running = 0
        self.node_tick(seats=1)   # q1 starts on the node before the hold ever looks at the queue
        self.lap()
        self.assertEqual(n.paused, {"b1"}, "q1 already running does not stop its board from being paused")
        for _ in range(3):
            self.lap()   # mac_polls() is never called: the Mac still reads q1 `queued`
        self.assertEqual(n.restarts, 0, "q1 is still in flight on the node, whatever the Mac's poll says")
        self.assertEqual(n.cut, [], "never cut: the restart waited")
        self.turn_ends("q1")
        self.lap()
        self.assertEqual(n.restarts, 1)
        self.assertEqual(n.cut, [])


class StartProdWaitsForItsServer(unittest.TestCase):
    """#6: under KillMode=process the unit is stopped when scripts/start-prod.sh exits, so its cleanup must
    not return before the server child has finished its graceful shutdown (bounded), and after the bound it
    kills only that child, never the detached broker. The real cleanup() is run in bash with the fake children."""

    SCRIPT = os.path.join(HERE, "..", "..", "scripts", "start-prod.sh")

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="sp-")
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
    def count(self, state, **kw):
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
        return mod.slot_busy("m1", **(kw or {"running_only": True}))

    def test_needs_input_card_does_not_count(self): self.assertEqual(self.count("needs_input"), 0)

    def test_waiting_card_does_not_count(self): self.assertEqual(self.count("waiting"), 0)

    def test_running_card_counts(self): self.assertEqual(self.count("running"), 1)

    def test_queued_card_does_not_count(self):
        """29/11: the node's own queue, copied by the poll, counted as turns: the drain never reached zero."""
        self.assertEqual(self.count("queued"), 0)

    def test_the_tray_still_counts_a_queued_card(self):
        """Point 4 of the review of #1927: only the drain stops counting them; the tray shows the load."""
        self.assertEqual(self.count("queued", running_only=False), 1)

    def test_a_queued_card_counts_when_the_nodes_queue_is_unknown(self):
        self.assertEqual(self.count("queued", running_only=True, with_queued=True), 1)
        self.assertEqual(self.count("needs_input", running_only=True, with_queued=True), 0)


class NodeQueueCommands(unittest.TestCase):
    """The two commands of the queue hold, run for real in bash (only `su - topics -c` and `curl` are
    stand-ins): the quoting crosses three shells, and a wrong quote fails on the node, not in a fake."""

    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="np-q-")
        self.addCleanup(shutil.rmtree, self.home, True)
        self.saved = {k: getattr(np, k) for k in ("ssh", "log")}
        self.addCleanup(lambda: [setattr(np, k, v) for k, v in self.saved.items()])
        np.log = lambda m: None

    def run_as_topics(self, cmd, path=None):
        self.assertTrue(cmd.startswith("su - topics -c "), cmd[:40])
        env = {**os.environ, "HOME": self.home, "PATH": (path + ":" if path else "") + "/usr/bin:/bin"}
        p = subprocess.run(["bash", "-c", "bash -c " + cmd[len("su - topics -c "):]], capture_output=True,
                           text=True, cwd=self.home, env=env)
        return R(p.returncode, p.stdout, p.stderr)

    def test_the_probe_names_the_boards_of_unfinished_node_cards_and_skips_the_paused_ones(self):
        import sqlite3
        os.makedirs(os.path.join(self.home, "topics-app", "data"))
        db = sqlite3.connect(os.path.join(self.home, "topics-app", "data", "topics.db"))
        db.execute("create table tasks (project_id text, status text, claude_task_id text)")
        db.execute("create table board_settings (project_id text, dispatch_paused integer)")
        db.executemany("insert into tasks values (?, ?, ?)", [
            ("b-todo", "todo", "node-run:1"), ("b-run", "in_progress", "node-run:2"), ("b-todo", "todo", "node-run:3"),
            ("b-done", "done", "node-run:4"), ("b-own", "todo", None), ("b-person", "todo", "node-run:5")])
        db.execute("insert into board_settings values ('b-person', 1)")
        db.commit(); db.close()
        r = self.run_as_topics(np.queue_boards_probe())
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.split(), ["b-run", "b-todo"])

    def test_the_running_probe_counts_turns_in_flight_and_skips_resting_cards(self):
        """The real probe, through the real quoting, on a real database: a card in progress that asks a
        person (`needs_input`) or declared a wait (`waiting`) holds no turn there."""
        import sqlite3
        os.makedirs(os.path.join(self.home, "topics-app", "data"))
        db = sqlite3.connect(os.path.join(self.home, "topics-app", "data", "topics.db"))
        db.execute("create table tasks (project_id text, status text, claude_task_id text, dispatch_state text)")
        db.executemany("insert into tasks values (?, ?, ?, ?)", [
            ("b1", "in_progress", "node-run:1", None), ("b1", "in_progress", "node-run:2", "running"),
            ("b2", "in_progress", "node-run:3", "needs_input"), ("b2", "in_progress", "node-run:4", "waiting"),
            ("b1", "todo", "node-run:5", None), ("b1", "in_progress", None, None)])
        db.commit(); db.close()
        r = self.run_as_topics(np.queue_running_probe())
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), "2")

    def test_the_pause_reaches_the_node_api_as_json_with_its_token(self):
        token = "ab" * 32
        os.makedirs(os.path.join(self.home, ".topics"))
        with open(os.path.join(self.home, ".topics", "daemon-state.json"), "w") as f:
            json.dump({"token": token, "port": 3333}, f)
        bindir, argsfile = os.path.join(self.home, "bin"), os.path.join(self.home, "curl.args")
        os.makedirs(bindir)
        with open(os.path.join(bindir, "curl"), "w") as f:
            f.write(f'#!/bin/bash\nprintf "%s\\n" "$@" > {argsfile}\n'
                    'body=""; while [ $# -gt 0 ]; do [ "$1" = -d ] && body="$2"; shift; done\n'
                    'case "$body" in *true*) echo \'{"dispatchPaused":true}\';; *) echo \'{"dispatchPaused":false}\';; esac\n')
        os.chmod(os.path.join(bindir, "curl"), 0o755)
        np.ssh = lambda ip, cmd, timeout=120, inp=None: self.run_as_topics(cmd, bindir)
        self.assertTrue(np.set_node_paused("1.2.3.4", "topics-app-muvn9s", True))
        with open(argsfile) as f:
            args = f.read().splitlines()
        self.assertIn('{"dispatchPaused":true}', args)
        self.assertIn(f"Authorization: Bearer {token}", args)
        self.assertEqual(args[args.index("-X") + 1], "PATCH")
        self.assertEqual(args[-1], "https://127.0.0.1:3333/api/boards/topics-app-muvn9s/settings")
        self.assertTrue(np.set_node_paused("1.2.3.4", "topics-app-muvn9s", False))

    def run_as_root(self, cmd):
        mark = os.path.join(self.home, ".topics", MARK_NAME)
        os.makedirs(os.path.dirname(mark), exist_ok=True)
        p = subprocess.run(["bash", "-c", cmd.replace(np.QUEUE_MARK, mark)], capture_output=True, text=True, cwd=self.home)
        return R(p.returncode, p.stdout, p.stderr), mark

    def test_the_mark_adds_boards_atomically_and_reads_back_empty_when_absent(self):
        np.ssh = lambda ip, cmd, timeout=120, inp=None: self.run_as_root(cmd)[0]
        r, mark = self.run_as_root(np.read_mark())
        self.assertEqual((r.returncode, r.stdout), (0, ""), "no mark: an empty list, exit 0")
        self.assertTrue(np.mark_held("1.2.3.4", ["b2", "b1"]))
        self.assertTrue(np.mark_held("1.2.3.4", ["b1", "b3"]))
        with open(mark) as f:
            self.assertEqual(f.read(), "b1\nb2\nb3\n")
        self.assertFalse(os.path.exists(mark + ".new"), "no half-written list left")
        r, _ = self.run_as_root(np.queue_read().split(" && echo")[0] + f" && echo '{np.QUEUE_SEP}' && printf 'b4\\n'"
                                 f" && echo '{np.QUEUE_RUNNING_SEP}' && printf '2\\n'")
        self.assertEqual(np.parse_queue_read(r.stdout), ({"b1", "b2", "b3"}, ["b4"], 2))
        r, _ = self.run_as_root(f"rm -f {np.QUEUE_MARK}")
        self.assertFalse(os.path.exists(mark))

    def test_a_mark_that_cannot_be_read_is_never_overwritten(self):
        np.ssh = lambda ip, cmd, timeout=120, inp=None: self.run_as_root(cmd)[0]
        _, mark = self.run_as_root("true")
        os.makedirs(mark)   # unreadable as a file: cat fails
        self.assertFalse(np.mark_held("1.2.3.4", ["b1"]))
        self.assertEqual(np.parse_queue_read("b1\n"), (None, None, None), "a read with no separator is no read")

    def test_a_board_name_that_could_break_the_quoting_never_reaches_the_node(self):
        sent = []
        np.ssh = lambda ip, cmd, timeout=120, inp=None: sent.append(cmd)
        self.assertFalse(np.set_node_paused("1.2.3.4", "b'; reboot; '", True))
        self.assertFalse(np.mark_held("1.2.3.4", ["b1", "b; reboot"]))
        self.assertEqual(sent, [])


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

        self.assertEqual(len(self.ssh_scripts), 1)
        script = self.ssh_scripts[0]
        self.assertIn('git -C $d config user.name "$(echo ', script)
        self.assertIn('git -C $d config user.email "$(echo ', script)
        self.assertEqual(base64.b64encode(b"Ada Lovelace").decode(), self.name64_in(script))
        self.assertEqual(base64.b64encode(b"ada@example.test").decode(), self.email64_in(script))

    def name64_in(self, script):
        return script.split('git -C $d config user.name "$(echo ')[1].split(" |")[0]

    def email64_in(self, script):
        return script.split('git -C $d config user.email "$(echo ')[1].split(" |")[0]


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
                                                  "run_harness_sync", "harness_targets", "QUEUE_MARK")}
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
        # `giro` now always tries `release_own_queue` (point 1 of the review of #1927): never the real,
        # global mark in a test.
        self._qmark_dir = tempfile.mkdtemp(prefix="np-giro-")
        self.addCleanup(shutil.rmtree, self._qmark_dir, True)
        np.QUEUE_MARK = os.path.join(self._qmark_dir, "node-pool-queue-held")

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

    def test_the_node_as_primary_resumes_the_boards_the_pool_before_it_paused(self):
        """Point 1 of the review of #1927, its last way: a handover to the permanent node. The pool there
        never manages itself, so the mark the old primary's pool left is resumed by the node's own giro."""
        import socket
        d = tempfile.mkdtemp(prefix="np-own-")
        self.addCleanup(shutil.rmtree, d, True)
        mark = os.path.join(d, MARK_NAME)
        with open(mark, "w") as f:
            f.write("b1\nb2\n")
        patches = []
        saved = {k: getattr(np, k, None) for k in ("QUEUE_MARK", "mac", "ensure_permanent", "log")}
        self.addCleanup(lambda: [setattr(np, k, v) for k, v in saved.items()])
        np.QUEUE_MARK, np.log = mark, lambda m: None
        np.mac = lambda method, path, body=None, timeout=30: patches.append((method, path, body)) or {"dispatchPaused": False}
        np.ensure_permanent = lambda state, fx: self.calls.append("ensure_permanent")
        np.local_role = lambda: "primary"
        np.permanent_server = lambda: {"name": socket.gethostname().split(".")[0], "id": 7}
        np.giro()
        self.assertEqual(patches, [("PATCH", "/api/boards/b1/settings", {"dispatchPaused": False}),
                                   ("PATCH", "/api/boards/b2/settings", {"dispatchPaused": False})])
        self.assertFalse(os.path.exists(mark), "the mark goes once every board runs")

    def test_a_bad_name_in_this_computers_mark_is_dropped_not_retried(self):
        """A name the mark should never hold kept the mark for ever and repeated every PATCH at each lap,
        undoing a pause a person set afterwards: it is dropped, as `release_hold` does on the node."""
        with open(np.QUEUE_MARK, "w") as f:
            f.write("b1\nbad;x\n")
        patches = []
        saved = {k: getattr(np, k, None) for k in ("mac", "log")}
        self.addCleanup(lambda: [setattr(np, k, v) for k, v in saved.items()])
        np.log = lambda m: None
        np.mac = lambda method, path, body=None, timeout=30: patches.append(path) or {"dispatchPaused": False}
        np.release_own_queue()
        self.assertEqual(patches, ["/api/boards/b1/settings"])
        self.assertFalse(os.path.exists(np.QUEUE_MARK), "the mark goes")
        np.release_own_queue()
        self.assertEqual(patches, ["/api/boards/b1/settings"], "and no PATCH is repeated")

    def test_a_missing_hetzner_token_does_not_block_the_queue_resume(self):
        """Point 1 of the review of #1927, its token way: `token()` raises SystemExit when no Hetzner
        token is readable (the .service's expected case without a secret-store entry); the resume of
        this computer's own queue must not depend on `permanent_server()` succeeding first."""
        with open(np.QUEUE_MARK, "w") as f:
            f.write("b1\n")
        patches = []
        saved = {k: getattr(np, k, None) for k in ("mac", "permanent_server", "log")}
        self.addCleanup(lambda: [setattr(np, k, v) for k, v in saved.items()])
        np.log = lambda m: None
        np.mac = lambda method, path, body=None, timeout=30: patches.append((method, path, body)) or {"dispatchPaused": False}
        np.permanent_server = lambda: (_ for _ in ()).throw(SystemExit("node-pool: token Hetzner non leggibile"))
        np.local_role = lambda: "primary"
        self.assertEqual(np.giro(), 0)
        self.assertEqual(patches, [("PATCH", "/api/boards/b1/settings", {"dispatchPaused": False})])
        self.assertFalse(os.path.exists(np.QUEUE_MARK))


class FakePrimary:
    """The primary's main server as the Mac sees it through the -L: pairing, machines, slots."""
    def __init__(self, mac_pending):
        import http.server, json as j, threading
        self.machines, self.pairings, self.patches, self.mac_pending = {}, {}, [], mac_pending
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
                outer.patches.append((mid, b))
                outer.machines.get(mid, {}).update(b)
                self.reply(200, outer.machines.get(mid, {}))

        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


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


class MacScheme(unittest.TestCase):
    """Point 1 of the review of #1927, its TLS way: `giro` runs on whichever computer is primary right now
    (module docstring), so `mac()` always calls into THIS computer's own server. NO_TLS=1
    (deploy/cloud-node/user-data.sh.tmpl) means that server speaks plain http, not https, and
    `node-pool.env` never sets NODE_POOL_MAC. A real server on a random port, not a faked `np.mac`: an
    https request against it fails exactly the way `WRONG_VERSION_NUMBER` did on 821bb678e9."""

    def setUp(self):
        self.saved_env = {k: os.environ.get(k) for k in ("NO_TLS", "NODE_POOL_MAC", "NODE_POOL_MAC_PORT")}
        self.addCleanup(self._restore_env)
        for k in self.saved_env:
            os.environ.pop(k, None)
        # Another bench leaves `np.mac` faked, with no teardown of its own: the real one, for a real server.
        saved_mac = np.mac
        self.addCleanup(setattr, np, "mac", saved_mac)
        np.mac = PRISTINE["mac"]

    def _restore_env(self):
        for k, v in self.saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def _serve(self):
        import http.server, threading
        received = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_PATCH(self):
                self.rfile.read(int(self.headers.get("Content-Length", 0)))
                received.append(self.path)
                body = b'{"dispatchPaused":false}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.shutdown)
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        return server.server_address[1], received

    def test_tls_stays_the_default_without_no_tls(self):
        os.environ["NODE_POOL_MAC_PORT"] = "9999"
        self.assertEqual(np.mac_base(), "https://127.0.0.1:9999")

    def test_no_tls_picks_http(self):
        os.environ["NO_TLS"] = "1"
        os.environ["NODE_POOL_MAC_PORT"] = "9999"
        self.assertEqual(np.mac_base(), "http://127.0.0.1:9999")

    def test_no_tls_reaches_a_real_plain_http_server_on_a_random_port(self):
        port, received = self._serve()
        os.environ["NO_TLS"] = "1"
        os.environ["NODE_POOL_MAC_PORT"] = str(port)
        self.assertEqual(np.mac("PATCH", "/api/boards/b1/settings", {"dispatchPaused": False}),
                          {"dispatchPaused": False})
        self.assertEqual(received, ["/api/boards/b1/settings"])


class QueuedOnPausedBoardDoesNotBlock(unittest.TestCase):
    """Point 4 of the review of #1927, the caso limite: a Mac card `queued` on a board a PERSON paused
    never starts, so the probe-broken fallback (`slot_busy(with_queued=True)`) must not count it as busy
    for ever."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="np-db-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.db_path = os.path.join(self.tmp, "topics.db")
        import sqlite3
        db = sqlite3.connect(self.db_path)
        db.execute("create table tasks (id text, machine_id text, status text, dispatch_state text, project_id text)")
        db.execute("create table board_settings (project_id text, dispatch_paused integer)")
        db.execute("insert into tasks values ('t1', 'm1', 'in_progress', 'queued', 'b-person')")
        db.execute("insert into board_settings values ('b-person', 1)")
        db.commit()
        db.close()
        self.saved = {k: getattr(np, k) for k in ("MAC_DB", "ssh", "log", "slot_busy", "queued_on_paused_boards")}
        self.addCleanup(lambda: [setattr(np, k, v) for k, v in self.saved.items()])
        np.MAC_DB, np.log = self.db_path, lambda m: None
        np.ssh = lambda ip, cmd, timeout=120, inp=None: R(127, "", "python3: not found")   # the node's own probe is broken
        # Another bench leaves `slot_busy` faked, with no teardown of its own: the real ones, against
        # the real (test) database above.
        np.slot_busy = PRISTINE["slot_busy"]
        np.queued_on_paused_boards = PRISTINE["queued_on_paused_boards"]

    def test_a_queued_card_on_a_persons_paused_board_does_not_hold_the_node(self):
        self.assertTrue(np.hold_node_queue({"machine_id": "m1"}, "1.2.3.4", "1"))

    def test_the_same_card_without_the_persons_pause_still_holds(self):
        import sqlite3
        db = sqlite3.connect(self.db_path)
        db.execute("update board_settings set dispatch_paused = 0")
        db.commit()
        db.close()
        self.assertFalse(np.hold_node_queue({"machine_id": "m1"}, "1.2.3.4", "1"))


if __name__ == "__main__":
    unittest.main()
