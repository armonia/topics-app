"""Bench for node-prep's wake_and_wait: fake commands, fake urlopen, fake clock. Run: python3 deploy/windows-node/test_node_prep.py

28/11: the wake command ran on every hook, before the tunnel was even tried. A PC that was awake and
answering got a failing wake (winwake), the hook vetoed the card, and the veto counted as a failed
wake until the breaker shut the node's seats. The tunnel is tried first now; the wake only runs when
nothing answers.

@covers LOSSLESS-04
"""
import contextlib, importlib.machinery, importlib.util, io, json, os, unittest, urllib.error

HERE = os.path.dirname(os.path.abspath(__file__))
loader = importlib.machinery.SourceFileLoader("node_prep", os.path.join(HERE, "node-prep"))
prep = importlib.util.module_from_spec(importlib.util.spec_from_loader("node_prep", loader))
loader.exec_module(prep)


class R:
    def __init__(self, rc=0, out=""): self.returncode, self.stdout = rc, out


class Names(unittest.TestCase):
    def test_the_node_starts_the_server_the_app_ships(self):
        with open(os.path.join(HERE, "..", "..", "desktop-tauri", "src-tauri", "tauri.conf.json")) as f:
            conf = json.load(f)
        server = next(b.split("/")[-1] for b in conf["bundle"]["externalBin"] if "topics-server" in b)
        for script in ("start-node.ps1", "install-node.ps1", "win-node-watchdog.ps1", "node-prep"):
            with open(os.path.join(HERE, script)) as f:
                self.assertIn(server, f.read(), script)


class WakeAndWait(unittest.TestCase):
    def setUp(self):
        self.events = []          # ordered: "probe:ok", "probe:down", "wake"
        self.tunnel = []          # scripted answers of the probe, consumed in order; the last one repeats
        self.wake_rc = 0
        self.now = 1000.0
        self._saved = (prep.run, prep.WAKE_CMD, prep.urllib.request.urlopen, prep.time.time, prep.time.sleep)

        def fake_run(cmd, timeout, cwd=None, input_text=None):
            self.events.append("wake")
            return R(self.wake_rc, "winwake output")

        def fake_urlopen(url, timeout=0):
            answer = self.tunnel.pop(0) if len(self.tunnel) > 1 else self.tunnel[0]
            self.events.append("probe:" + ("ok" if answer in ("ok", 401) else "down"))
            if answer == "ok":
                return object()
            if isinstance(answer, int):
                raise urllib.error.HTTPError(url, answer, "x", {}, None)
            raise OSError("connection refused")

        def fake_sleep(s): self.now += s

        prep.run = fake_run
        prep.WAKE_CMD = "winwake pc"
        prep.urllib.request.urlopen = fake_urlopen
        prep.time.time = lambda: self.now
        prep.time.sleep = fake_sleep

    def tearDown(self):
        prep.run, prep.WAKE_CMD, prep.urllib.request.urlopen, prep.time.time, prep.time.sleep = self._saved

    def test_tunnel_alive_never_runs_the_wake(self):
        self.tunnel = ["ok"]
        prep.wake_and_wait()
        self.assertEqual(self.events, ["probe:ok"])

    def test_a_401_from_the_node_is_an_answer(self):
        self.tunnel = [401]
        prep.wake_and_wait()
        self.assertNotIn("wake", self.events)

    def test_tunnel_down_wakes_once_and_then_waits_for_it(self):
        self.tunnel = ["down", "down", "ok"]
        prep.wake_and_wait()
        self.assertEqual(self.events, ["probe:down", "wake", "probe:down", "probe:ok"])

    def test_failed_wake_with_the_tunnel_down_still_stops_the_card(self):
        self.tunnel = ["down"]
        self.wake_rc = 1
        with self.assertRaises(SystemExit) as e:
            prep.wake_and_wait()
        self.assertEqual(e.exception.code, 2)
        self.assertEqual(self.events, ["probe:down", "wake"])

    def test_wake_exit_3_says_another_network_and_does_not_wait_90_s(self):
        # 28/11, Attilio abroad: winwake exits 3 when the Mac is not on the PC's LAN.
        self.tunnel = ["down"]
        self.wake_rc = 3
        start = self.now
        err = io.StringIO()
        with self.assertRaises(SystemExit) as e, contextlib.redirect_stderr(err):
            prep.wake_and_wait()
        self.assertEqual(e.exception.code, 2)
        self.assertEqual(self.events, ["probe:down", "wake"])
        self.assertEqual(self.now, start)
        # The card's note says why, and it is not "the PC does not wake up".
        self.assertIn("another network", err.getvalue())
        self.assertNotIn("does not wake up", err.getvalue())

    def test_no_wake_command_and_no_tunnel_waits_then_fails_without_waking(self):
        prep.WAKE_CMD = ""
        self.tunnel = ["down"]
        with self.assertRaises(SystemExit):
            prep.wake_and_wait()
        self.assertNotIn("wake", self.events)

    def test_tunnel_that_never_comes_up_after_the_wake_fails_with_the_tunnel_message(self):
        self.tunnel = ["down"]
        with self.assertRaises(SystemExit):
            prep.wake_and_wait()
        self.assertEqual(self.events.count("wake"), 1)


if __name__ == "__main__":
    unittest.main()
