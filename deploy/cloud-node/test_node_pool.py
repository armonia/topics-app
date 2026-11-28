"""Bench for the permanent-node drain: fake DB (slot_busy) and fake ssh. Run: python3 deploy/cloud-node/test_node_pool.py

@covers WORKTREE-STD-12 (BundleNeverStays)
"""
import base64, importlib.machinery, importlib.util, os, re, shutil, subprocess, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
os.environ["NODE_POOL_LOG"] = "/tmp/node-pool-test.log"
loader = importlib.machinery.SourceFileLoader("node_pool", os.path.join(HERE, "node-pool"))
np = importlib.util.module_from_spec(importlib.util.spec_from_loader("node_pool", loader))
loader.exec_module(np)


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
        self.assertEqual(self.patches, [])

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
        self.assertNotIn(0, self.patches)
        self.assertIn(1, self.patches)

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
        self.assertNotIn(0, self.patches)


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
            return R(0, '{"losslessRestart":%s}' % ("true" if self.server_has_bridge else "false"))
        if "show topics.service -p KillMode" in cmd:
            return R(0, self.killmode + "\n")
        if "pgrep" in cmd:
            return R(0, "0\n")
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
            self._restart()
            return R(0)
        return R(0)


class LosslessRealign(unittest.TestCase):
    """@covers LOSSLESS-03

    The pool makes the node's restart lossless before trusting it, carries the Mac commit to the node
    even when it is only on the Mac, and realigns at full seats once the node is lossless."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="np-", dir="/tmp")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.node = FakeNode(self.tmp)
        self.mac_commit, self.running = "mac1", 0
        self.patches, self.scp, self.logs, self.bundles_made = [], [], [], []
        self.saved = {k: getattr(np, k) for k in ("ssh", "mac", "slot_busy", "commit_of_mac", "tunnel_alive", "save_state", "log", "ST", "APP_DIR")}
        self.saved_run = np.subprocess.run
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
        self.assertEqual(self.patches, [2], "no new cards, the seats follow the turns")
        self.running = 1
        self.lap()
        self.assertEqual(n.head, "old")
        self.running = 0
        sl = self.lap()
        self.assertEqual(n.head, "mac1", "reaches the Mac commit as soon as the turns of that moment are over")
        self.assertEqual([rc for _, rc in n.checkouts], [0], "no exit 128: the commit came in a bundle")
        self.assertEqual(sl["aligned"], "mac1")
        self.assertEqual(self.patches[-1], self.slots, "full seats back after the restart")
        self.assertNotIn(0, self.patches)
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


if __name__ == "__main__":
    unittest.main()
