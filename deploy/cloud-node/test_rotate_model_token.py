"""Bench for rotate-model-token and wire_model with fake ssh and curl. Run: python3 deploy/cloud-node/test_rotate_model_token.py

The token must never reach a command line, the old token must stay valid until the swap is proven,
and a failed swap must hand the primary back to the old token.
"""
import importlib.machinery, importlib.util, json, os, stat, subprocess, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "rotate-model-token")
NEW = "tmt_NEWSECRETVALUE"

FAKE_SSH = """#!/bin/sh
# records argv and stdin; answers the result poll and the old-token check from env
echo "ARGV: $*" >> "$LOG"
case "$*" in
  *"cat '"*"/result'"*) printf '%s' "$FAKE_RESULT" ;;
  *"check-old"*) printf '%s' "$FAKE_OLD_CODE" ;;
  *"cat > '"*"/swap.sh'"*) cat > "$SWAP_COPY" ;;
  *) cat > /dev/null ;;
esac
"""
FAKE_CURL = """#!/bin/sh
echo "CURL: $*" >> "$LOG"
case "$*" in
  *"model-token?keepPrevious=1"*) printf '{"token":"%s"}' "$FAKE_NEW" ;;
  *"model-token/finish"*) echo "FINISH: $(cat)" >> "$LOG" ;;
esac
"""


class Rotate(unittest.TestCase):
    def run_script(self, result, old_code="401"):
        d = tempfile.mkdtemp()
        for name, body in (("ssh", FAKE_SSH), ("curl", FAKE_CURL), ("sleep", "#!/bin/sh\n")):
            p = os.path.join(d, name)
            open(p, "w").write(body)
            os.chmod(p, 0o755)
        self.log, self.swap = os.path.join(d, "log"), os.path.join(d, "swap.sh")
        env = dict(os.environ, SSH_BIN=os.path.join(d, "ssh"), CURL_BIN=os.path.join(d, "curl"),
                   SLEEP_BIN=os.path.join(d, "sleep"), LOG=self.log, SWAP_COPY=self.swap,
                   FAKE_RESULT=result, FAKE_OLD_CODE=old_code, FAKE_NEW=NEW, MACHINE_ID="m1")
        r = subprocess.run(["sh", SCRIPT, "root@node", "http://127.0.0.1:3301"], env=env, capture_output=True, text=True, timeout=30)
        self.out = open(self.log).read() if os.path.exists(self.log) else ""
        return r

    def test_proven_swap_revokes_the_old_token_and_checks_it(self):
        r = self.run_script("ok")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('FINISH: {"keep":"new"}', self.out)
        self.assertIn("keepPrevious=1", self.out)  # old stays valid until proven
        self.assertIn("check-old", self.out)

    def test_failed_swap_hands_the_primary_back_to_the_old_token(self):
        r = self.run_script("rolled-back")
        self.assertEqual(r.returncode, 1)
        self.assertIn('FINISH: {"keep":"old"}', self.out)
        self.assertNotIn('"keep":"new"', self.out)

    def test_no_answer_leaves_both_tokens_valid(self):
        r = self.run_script("")
        self.assertEqual(r.returncode, 2)
        self.assertNotIn("FINISH", self.out)

    def test_old_token_still_accepted_fails_the_rotation(self):
        r = self.run_script("ok", old_code="200")
        self.assertEqual(r.returncode, 3)

    def test_token_never_in_any_command_line_or_output(self):
        r = self.run_script("ok")
        self.assertNotIn(NEW, self.out)
        self.assertNotIn(NEW, r.stdout + r.stderr)

    def test_swap_script_proves_the_token_with_a_real_call_and_rolls_back(self):
        self.run_script("ok")
        swap = open(self.swap).read()
        self.assertIn("count_tokens", swap)
        self.assertIn('= 200 ]', swap)            # only a real 200 counts as healthy
        self.assertNotIn("healthz", swap)         # an unauthenticated 401 proves nothing
        self.assertIn("rolled-back", swap)
        self.assertIn('cp -p "$B/$n" "$f"', swap)  # the rollback restores the saved files
        self.assertNotIn("/root/.model-backup", swap)  # every run has its own backup directory
        self.assertIn('python3 - "$R/new.token"', swap)  # the token reaches python as a file path, not as a value

    def test_wire_model_sends_the_token_on_stdin_only(self):
        loader = importlib.machinery.SourceFileLoader("node_pool", os.path.join(HERE, "node-pool"))
        np = importlib.util.module_from_spec(importlib.util.spec_from_loader("node_pool", loader))
        os.environ["NODE_POOL_LOG"] = "/tmp/node-pool-test.log"
        loader.exec_module(np)
        calls = []
        np.mac = lambda m, path, body=None, timeout=30: {"token": NEW}
        np.time.sleep = lambda s: None

        class R:
            def __init__(s, rc=0, out=""): s.returncode, s.stdout, s.stderr = rc, out, ""

        def fake_ssh(ip, cmd, timeout=120, inp=None):
            calls.append((cmd, inp))
            return R(0, "200")
        np.ssh = fake_ssh
        np.wire_model({"ip": "1.2.3.4", "machine_id": "m1", "n": 1, "fixed": True})
        for cmd, _ in calls:
            self.assertNotIn(NEW, cmd)
        self.assertTrue(any(inp and NEW in inp for _, inp in calls))
        written = json.loads(next(i for c, i in calls if "python3 -c" in c))
        self.assertNotIn(NEW, written["dropin"])
        self.assertIn("EnvironmentFile=", written["dropin"])


if __name__ == "__main__":
    unittest.main()
