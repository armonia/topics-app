"""Executes the remote model wiring script of node-pool in a sandbox (fake systemctl, curl, runuser,
sleep) and checks the rotation guard. Run: python3 deploy/cloud-node/test_model_wire.py
"""
import importlib.machinery, importlib.util, json, os, subprocess, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
os.environ.setdefault("NODE_POOL_LOG", os.path.join(tempfile.gettempdir(), "node-pool-wire-test.log"))
loader = importlib.machinery.SourceFileLoader("node_pool_wire", os.path.join(HERE, "node-pool"))
np = importlib.util.module_from_spec(importlib.util.spec_from_loader("node_pool_wire", loader))
loader.exec_module(np)
TOKEN = "tmt_SECRETVALUE"
REAL_SLOT_BUSY = np.slot_busy

FAKES = {
    "systemctl": '#!/bin/sh\necho "systemctl $*" >> "$LOG"\ncase "$1" in restart) exit "${FAKE_RESTART_RC:-0}";; is-active) exit "${FAKE_ACTIVE_RC:-0}";; esac\n',
    "runuser": '#!/bin/sh\necho "runuser $*" >> "$LOG"\nshift 3\nexec "$@"\n',
    "sleep": "#!/bin/sh\n",
    # macOS has no flock(1): same contract, `flock -n <fd>`, fails with 1 when the lock is held
    "flock": '#!/usr/bin/env python3\nimport fcntl, sys\ntry:\n    fcntl.flock(int(sys.argv[2]), fcntl.LOCK_EX | fcntl.LOCK_NB)\nexcept OSError:\n    sys.exit(1)\n',
    # health: healthz answers; the proxy answers 200 only to the token in FAKE_GOOD_TOKEN
    "curl": '#!/bin/sh\ncfg=$(cat 2>/dev/null || true)\ncase "$*" in\n *healthz*) printf "%s" "${FAKE_HEALTH:-401}";;\n *count_tokens*) case "$cfg" in *"Bearer $FAKE_GOOD_TOKEN"*) printf 200;; *) printf 401;; esac;;\nesac\n',
}


class Wire(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.bin = os.path.join(self.d, "bin")
        os.makedirs(self.bin)
        for n, body in FAKES.items():
            p = os.path.join(self.bin, n)
            with open(p, "w") as f:
                f.write(body)
            os.chmod(p, 0o755)
        self.etc, self.home = os.path.join(self.d, "etc"), os.path.join(self.d, "home")
        os.makedirs(os.path.join(self.home, ".claude"))
        self.log = os.path.join(self.d, "log")

    def run_wire(self, script=None, good=TOKEN, **env):
        base = "http://127.0.0.1:3301"
        payload = {"settings": json.dumps({"env": {"ANTHROPIC_AUTH_TOKEN": TOKEN}}),
                   "dropin": f"[Service]\nEnvironment=ANTHROPIC_BASE_URL={base}\nEnvironmentFile=/etc/topics/model.env\n",
                   "envfile": f"ANTHROPIC_AUTH_TOKEN={TOKEN}\n"}
        script = script or np.wire_script(etc=self.etc, home=self.home, lock=os.path.join(self.d, "lock"))
        e = dict(os.environ, PATH=f"{self.bin}:{os.environ['PATH']}", LOG=self.log, FAKE_GOOD_TOKEN=good, **env)
        return subprocess.run(["bash", "-c", script], input=json.dumps(payload), capture_output=True, text=True, env=e, timeout=60)

    def logged(self):
        return open(self.log).read() if os.path.exists(self.log) else ""

    def test_happy_path_modes_and_user_write(self):
        r = self.run_wire()
        self.assertEqual(r.returncode, 0, r.stderr)
        envf = os.path.join(self.etc, "topics/model.env")
        self.assertEqual(os.stat(envf).st_mode & 0o777, 0o600)
        self.assertIn(TOKEN, open(envf).read())
        conf = open(os.path.join(self.etc, "systemd/system/topics.service.d/model.conf")).read()
        self.assertNotIn(TOKEN, conf)
        self.assertIn("EnvironmentFile=", conf)
        self.assertIn("runuser -u topics -- python3", self.logged())  # settings.json is written as topics
        self.assertNotIn(TOKEN, r.stdout + r.stderr + self.logged())

    def test_planted_symlink_is_not_followed(self):
        victim = os.path.join(self.d, "victim")
        with open(victim, "w") as f:
            f.write("keep")
        os.chmod(victim, 0o644)
        os.symlink(victim, os.path.join(self.home, ".claude/settings.json.tmp"))
        r = self.run_wire()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(open(victim).read(), "keep")
        self.assertEqual(os.stat(victim).st_mode & 0o777, 0o644)

    def test_a_failing_restart_fails_the_script(self):
        r = self.run_wire(FAKE_RESTART_RC="1")
        self.assertNotEqual(r.returncode, 0)

    def test_service_not_active_fails(self):
        self.assertNotEqual(self.run_wire(FAKE_ACTIVE_RC="3").returncode, 0)

    def test_health_uses_the_installed_token(self):
        # the proxy only accepts another token than the one installed: the check must fail
        self.assertNotEqual(self.run_wire(good="tmt_OTHER").returncode, 0)

    def test_no_set_e_would_be_caught(self):
        self.assertTrue(np.wire_script().startswith("set -euo pipefail"))

    def test_second_run_is_blocked_by_the_lock(self):
        import fcntl
        lock = os.path.join(self.d, "lock")
        with open(lock, "w") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            r = self.run_wire(script=np.wire_script(etc=self.etc, home=self.home, lock=lock))
        self.assertEqual(r.returncode, 75)


class Guard(unittest.TestCase):
    def setUp(self):
        self.calls = []
        np.load_state = lambda: {"slots": {"1": {"ip": "1.2.3.4", "machine_id": "m1", "slots": 3}}}
        np.ssh = lambda *a, **k: type("R", (), {"returncode": 0, "stdout": "", "stderr": ""})()
        np.wire_model = lambda sl, restore_slots=None: self.calls.append(restore_slots)
        np.log = lambda m: None

    def test_busy_or_undrained_node_is_untouched(self):
        for slots, busy in ((2, 0), (0, 1)):
            np.mac = lambda m, p, b=None, timeout=30, s=slots: {"slots": s}
            np.slot_busy = lambda mid, running_only=False, with_queued=False, b=busy: b
            self.assertEqual(np.rotate_model(), 1)
        self.assertEqual(self.calls, [])

    def test_drained_node_rotates_and_restores_slots(self):
        np.mac = lambda m, p, b=None, timeout=30: {"slots": 0}
        np.slot_busy = lambda mid, running_only=False, with_queued=False: 0
        self.assertEqual(np.rotate_model(), 0)
        self.assertEqual(self.calls, [3])

    def test_queued_card_on_the_node_blocks_the_rotation(self):
        # The real query on a throwaway Mac database: the node's own queue cannot be read here,
        # so a `queued` card counts as a turn and the node must not be rewired under it.
        import sqlite3
        d = tempfile.mkdtemp(dir=tempfile.gettempdir())
        db = os.path.join(d, "mac.db")
        con = sqlite3.connect(db)
        con.execute("create table tasks (id text, machine_id text, status text, dispatch_state text)")
        con.execute("insert into tasks values ('q1', 'm1', 'in_progress', 'queued')")
        con.commit()
        con.close()
        np.MAC_DB = db
        np.slot_busy = REAL_SLOT_BUSY
        np.mac = lambda m, p, b=None, timeout=30: {"slots": 0}
        self.assertEqual(np.rotate_model(), 1)
        self.assertEqual(self.calls, [])


if __name__ == "__main__":
    unittest.main()
