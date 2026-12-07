#!/usr/bin/env python3
"""Tests for cron-host-migrate.py. Run: python3 tools/jarvis-channels/scripts/test_cron_host_migrate.py"""
import copy, importlib.util, json, os, re, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.environ.get("CHM_SCRIPT") or os.path.join(HERE, "cron-host-migrate.py")  # CHM_SCRIPT: a mutated copy
FIXTURE = os.path.join(HERE, "..", "tests", "fixtures", "cron-host-migrate-jobs.json")

# The fixtures are written for this layout of synced checkouts; set here so `cargo test` passes on any machine,
# not only under the CI job that exports the same values.
os.environ.setdefault("JC_SYNCED_ROOTS", ".claude/jarvis:.topics/agents/jarvis")
os.environ.setdefault("JC_RUNTIME_ROOTS", ".claude/jarvis")

spec = importlib.util.spec_from_file_location("cron_host_migrate", SCRIPT)
chm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(chm)


def expand_home(s, home):
    """Same semantics as the scheduler: $HOME and ${HOME} anywhere, `~` only alone or before a `/` at the start."""
    s = s.replace("${HOME}", home).replace("$HOME", home)
    if s == "~" or s.startswith("~/"):
        s = home + s[1:]
    return s


def run_strings(run):
    """Every string the scheduler expands: argv, cwd, env values, input."""
    out = list(run.get("argv", []))
    out += [run[k] for k in ("cwd", "input") if isinstance(run.get(k), str)]
    out += [v for v in (run.get("env") or {}).values() if isinstance(v, str)]
    return out


def command_job(argv, name="job", **run):
    return {"id": "t-" + name, "name": name, "paused": False, "run": dict({"kind": "command", "argv": argv}, **run)}


def agent_job(prompt, name="agent"):
    return {"id": "t-" + name, "name": name, "paused": False, "run": {"kind": "agent", "prompt": prompt}}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = self.tmp.name  # an empty fake home: no script bodies to read unless a test writes them
        self.addCleanup(self.tmp.cleanup)

    def one(self, job, **kw):
        res, det = chm.migrate([job], self.home, **kw)
        return res[0], det[0]

    def write(self, rel, text):
        p = os.path.join(self.home, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w") as f:
            f.write(text)


class FixtureMigration(Base):
    """The realistic fixture: nothing machine-specific may survive, and $HOME must expand on another machine."""

    def setUp(self):
        super().setUp()
        with open(FIXTURE) as f:
            self.jobs = json.load(f)
        self.res, self.det = chm.migrate(copy.deepcopy(self.jobs), self.home)

    def test_no_home_path_left(self):
        bad = re.compile(r"/Users/|/home/[A-Za-z]|(?<![\w$])~(?:/|$)")
        for j in self.res:
            for s in run_strings(j["run"]) + [j["run"].get("prompt", "")]:
                self.assertIsNone(bad.search(s), "%s: %r" % (j["id"], s))

    def test_expands_to_another_machine(self):
        other = "/home/deploy"
        for j in self.res:
            for s in run_strings(j["run"]):
                e = expand_home(s, other)
                self.assertNotIn("/Users/alice", e)
                self.assertNotIn("/home/bob", e)
                self.assertNotIn("$HOME", e)
        byid = {j["id"]: j for j in self.res}
        punto = byid["fx-punto-0001"]["run"]
        self.assertEqual(expand_home(punto["env"]["PATH"], other), "/home/deploy/bin:/home/deploy/bin:/opt/homebrew/bin:/usr/bin:/bin")
        self.assertEqual(expand_home(punto["argv"][2], other), "/home/deploy/.claude/jarvis/scripts/punto/punto")
        self.assertEqual(expand_home(punto["cwd"], other), "/home/deploy/.claude/jarvis")
        hub = byid["fx-hub-giro-0003"]["run"]
        self.assertEqual(expand_home(hub["argv"][1], other), "/home/deploy/.claude/jarvis/tools/usage-hub/bin/usage-hub.mjs")
        self.assertEqual(expand_home(hub["cwd"], other), "/home/deploy/.claude/jarvis/tools/usage-hub")
        self.assertEqual(expand_home(hub["env"]["PATH"], other), "/home/deploy/bin:/opt/homebrew/bin:/usr/bin:/bin")
        inp = byid["fx-input-0005"]["run"]
        self.assertEqual(expand_home(inp["cwd"], other), "/home/deploy")
        self.assertIn("/home/deploy/.claude/jarvis/state/x.json", expand_home(inp["input"], other))
        sh = byid["fx-hub-sh-0004"]["run"]["argv"][2]
        self.assertTrue(sh.startswith("cd $HOME/.claude/jarvis/tools/usage-hub"))
        self.assertIn(">> $HOME/.cache/consumo.log", sh)

    def test_tilde_in_middle_of_string_is_never_left(self):
        brief = {j["id"]: j for j in self.res}["fx-brief-0002"]["run"]["env"]
        self.assertEqual(brief["PATH"], "$HOME/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/bin:/bin")
        self.assertEqual(brief["HOME_BIN"], "$HOME")

    def test_agent_prompt_rewritten(self):
        p = {j["id"]: j for j in self.res}["fx-agent-0008"]["run"]["prompt"]
        self.assertIn("$HOME/Projects/site/notes.md", p)
        self.assertIn("$HOME/Projects/site/todo.md", p)
        self.assertIn("$HOME/bin/mac-libero", p)

    def test_hosts_of_the_fixture(self):
        host = {j["id"]: (j["host"], j.get("host_reason")) for j in self.res}
        self.assertEqual(host["fx-hub-giro-0003"][0], "principale")
        self.assertEqual(host["fx-channels-0006"][0], "principale")
        self.assertEqual(host["fx-agent-0009"][0], "principale")
        self.assertEqual(host["fx-keychain-0007"][0], "mac")
        self.assertIn("security", host["fx-keychain-0007"][1])
        self.assertEqual(host["fx-agent-0008"][0], "mac")
        self.assertIn("mac-libero", host["fx-agent-0008"][1])

    def test_main_node_commands_are_bare_names(self):
        byid = {j["id"]: j["run"] for j in self.res}
        self.assertEqual(byid["fx-hub-giro-0003"]["argv"][0], "node")
        self.assertEqual(byid["fx-channels-0006"]["argv"], ["jarvis-channels", "health"])
        self.assertIn(" node $HOME/", byid["fx-hub-sh-0004"]["argv"][2])

    def test_idempotent(self):
        again, _ = chm.migrate(copy.deepcopy(self.res), self.home)
        self.assertEqual(again, self.res)

    def test_input_is_not_modified_and_other_fields_kept(self):
        for old, new in zip(self.jobs, self.res):
            for k in ("id", "name", "paused", "schedule", "deliver"):
                self.assertEqual(old.get(k), new.get(k))
        self.assertEqual(self.jobs, json.load(open(FIXTURE)))


class Rules(Base):
    def test_security_in_shell_script_is_mac(self):
        r, _ = self.one(command_job(["/bin/sh", "-c", "t=$(security find-generic-password -s x -w); echo $t"]))
        self.assertEqual(r["host"], "mac")
        self.assertIn("security", r["host_reason"])

    def test_security_after_cron_clean_wrapper(self):
        argv = ["$HOME/.topics/agents/jarvis/bin/cron-clean", "Nice name", "/bin/sh", "-c",
                "export T=$(security find-generic-password -s a -w); run \"$T\""]
        r, _ = self.one(command_job(argv))
        self.assertEqual(r["host"], "mac")

    def test_security_word_in_echoed_text_is_not_a_command(self):
        r, _ = self.one(command_job(["/bin/sh", "-c", "echo security find-generic-password is slow"]))
        self.assertEqual(r["host"], "principale")

    def test_osascript_in_agent_prompt_is_mac(self):
        r, _ = self.one(agent_job("Close the dialog with `osascript -e 'tell application \"X\" to quit'` and report."))
        self.assertEqual(r["host"], "mac")
        self.assertIn("osascript", r["host_reason"])

    def test_osascript_in_a_prohibition_is_doubtful_not_mac(self):
        r, (host, _reason, doubts, _ov) = self.one(agent_job("Use only ls and scp (never osascript or cliclick)."))
        self.assertEqual(r["host"], "principale")
        self.assertTrue(any("osascript" in d for d in doubts))

    def test_keychain_in_prose_is_doubtful(self):
        r, (_h, _r, doubts, _o) = self.one(agent_job("The password is in the Keychain under service foo."))
        self.assertEqual(r["host"], "principale")
        self.assertTrue(any("Keychain" in d for d in doubts))

    def test_homebrew_jarvis_channels_health_is_main_and_rewritten(self):
        r, _ = self.one(command_job(["/opt/homebrew/bin/jarvis-channels", "health"], name="Salute dei canali"))
        self.assertEqual(r["host"], "principale")
        self.assertEqual(r["run"]["argv"], ["jarvis-channels", "health"])

    def test_usr_local_bin_portable_is_rewritten(self):
        r, _ = self.one(command_job(["/usr/local/bin/gh", "pr", "list"]))
        self.assertEqual(r["host"], "principale")
        self.assertEqual(r["run"]["argv"][0], "gh")

    def test_service_binary_in_library_is_rewritten(self):
        r, _ = self.one(command_job(["/Users/alice/Library/Application Support/jarvis-channels/jarvis-channels", "echo", "hi"]))
        self.assertEqual(r["host"], "principale")
        self.assertEqual(r["run"]["argv"], ["jarvis-channels", "echo", "hi"])

    def test_other_binary_in_library_is_mac_with_reason(self):
        r, _ = self.one(command_job(["$HOME/Library/Application Support/jarvis-channels/other-tool", "x"]))
        self.assertEqual(r["host"], "mac")
        self.assertIn("other-tool", r["host_reason"])

    def test_unknown_homebrew_binary_is_mac_and_doubtful(self):
        r, (_h, _r, doubts, _o) = self.one(command_job(["/opt/homebrew/bin/some-odd-tool", "x"]))
        self.assertEqual(r["host"], "mac")
        self.assertTrue(doubts)
        self.assertEqual(r["run"]["argv"][0], "/opt/homebrew/bin/some-odd-tool")  # Mac jobs are not rewritten

    def test_task_sync_in_path_but_portable_command_is_main(self):
        # the old rules looked for "task-sync" in the path and sent this to the Mac
        self.write(".claude/jarvis/scripts/task-sync/diario.mjs", "import fs from 'node:fs';\nconsole.log('ok');\n")
        r, _ = self.one(command_job(["/opt/homebrew/bin/node", "$HOME/.claude/jarvis/scripts/task-sync/diario.mjs", "x"],
                                    name="Ore di supporto"))
        self.assertEqual(r["host"], "principale")
        self.assertEqual(r["run"]["argv"][0], "node")

    def test_names_never_decide(self):
        for name in ("backup salute promemoria beeper iphone", "task-sync mac-libero"):
            r, _ = self.one(command_job(["/opt/homebrew/bin/node", "$HOME/.claude/jarvis/tools/usage-hub/bin/usage-hub.mjs", "giro"], name=name))
            self.assertEqual(r["host"], "principale", name)

    def test_script_body_calling_remindctl_is_mac(self):
        self.write(".claude/jarvis/scripts/task-sync/task-sync.mjs",
                   "import {execFileSync} from 'node:child_process';\nexecFileSync('remindctl', ['list']);\n")
        r, _ = self.one(command_job(["node", "$HOME/.claude/jarvis/scripts/task-sync/task-sync.mjs"]))
        self.assertEqual(r["host"], "mac")
        self.assertIn("remindctl", r["host_reason"])

    def test_a_script_marked_portable_stays_on_the_main_node(self):
        body = "#!/usr/bin/env python3\n{mark}import shutil, subprocess\nif shutil.which('security'):\n    subprocess.run(['security', 'find-generic-password', '-s', 'x', '-a', 'y', '-w'])\n"
        self.write(".claude/jarvis/scripts/p/p", body.format(mark=""))
        r, _ = self.one(command_job(["$HOME/.claude/jarvis/scripts/p/p", "giro"]))
        self.assertEqual(r["host"], "mac", "an unmarked guarded Keychain call still pins it")
        self.write(".claude/jarvis/scripts/p/p", body.format(mark="# jarvis-host: portable (secrets via a file on Linux)\n"))
        r, _ = self.one(command_job(["$HOME/.claude/jarvis/scripts/p/p", "giro"]))
        self.assertEqual(r["host"], "principale")

    def test_script_body_docstring_mention_is_not_a_call(self):
        self.write(".claude/jarvis/scripts/x/x.py",
                   '"""Reads state/backup-mac.json; never runs `backup-mac status`."""\nSTATE = "state/backup-mac.json"\n')
        r, _ = self.one(command_job(["python3", "$HOME/.claude/jarvis/scripts/x/x.py"]))
        self.assertEqual(r["host"], "principale")

    def test_shell_script_body_with_variable_command(self):
        self.write(".claude/jarvis/scripts/y/y", "#!/bin/zsh\nA=$HOME/bin/iphone-agente\n$A status\n")
        r, _ = self.one(command_job(["$HOME/.claude/jarvis/scripts/y/y"]))
        self.assertEqual(r["host"], "mac")
        self.assertIn("iphone-agente", r["host_reason"])

    def test_no_scan_bodies_flag(self):
        self.write(".claude/jarvis/scripts/y/y.py", 'import subprocess\nsubprocess.run(["osascript", "-e", "x"])\n')
        job = command_job(["python3", "$HOME/.claude/jarvis/scripts/y/y.py"])
        self.assertEqual(self.one(job)[0]["host"], "mac")
        self.assertEqual(self.one(job, scan_bodies=False)[0]["host"], "principale")

    def test_backup_mac_command_is_mac_with_reason(self):
        r, _ = self.one(command_job(["$HOME/.local/bin/backup-mac", "status"], name="Backup check"))
        self.assertEqual(r["host"], "mac")
        self.assertIn("backup-mac", r["host_reason"])

    def test_project_checkout_cwd_is_mac(self):
        r, _ = self.one(command_job(["/opt/homebrew/bin/python3", "-m", "pkg.run"], cwd="/Users/alice/Projects/pkg"))
        self.assertEqual(r["host"], "mac")
        self.assertIn("~/Projects", r["host_reason"])
        self.assertEqual(r["run"]["cwd"], "$HOME/Projects/pkg")

    def test_path_outside_synced_folders_is_mac_and_doubtful(self):
        r, (_h, _r, doubts, _o) = self.one(command_job(["/bin/sh", "-lc", "$HOME/bin/some-tool --x"]))
        self.assertEqual(r["host"], "mac")
        self.assertTrue(doubts)

    def test_bsd_date_is_mac(self):
        r, _ = self.one(command_job(["/bin/sh", "-c", "echo $(date -v-1d +%F)"]))
        self.assertEqual(r["host"], "mac")

    def test_every_mac_job_has_a_reason(self):
        with open(FIXTURE) as f:
            res, _ = chm.migrate(json.load(f), self.home)
        for j in res:
            if j["host"] == "mac":
                self.assertTrue(j.get("host_reason"), j["id"])
            else:
                self.assertNotIn("host_reason", j)


class ShellParser(unittest.TestCase):
    def cmds(self, script):
        out = []
        for words in chm.shell_commands(script):
            facts = []
            chm.analyze(words, facts)
            out += [f.base for f in facts if not f.wrapper]
        return out

    def test_pipes_substitutions_and_redirects(self):
        self.assertEqual(self.cmds('out=$(foo --a | bar) || exit 1; baz >/dev/null 2>&1'), ["foo", "bar", "exit", "baz"])

    def test_comment_with_apostrophe_does_not_break_quoting(self):
        self.assertEqual(self.cmds("# it's a comment\nreal-cmd arg\n"), ["real-cmd"])

    def test_for_loop_body_and_wrappers(self):
        self.assertEqual(self.cmds("for i in 1 2; do /opt/homebrew/bin/timeout 300 tool --x && exit 0; sleep 1; done"),
                         ["tool", "exit", "sleep"])

    def test_nested_shell(self):
        self.assertIn("osascript", self.cmds("nohup sh -c 'osascript -e x' >>log 2>&1"))

    def test_env_nice_prefixes(self):
        self.assertEqual(self.cmds("env A=1 nice -n 5 exec mytool x"), ["mytool"])


class Safety(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.live_dir = os.path.join(self.tmp.name, "Support", "jarvis-channels")
        os.makedirs(self.live_dir)
        self.live = os.path.join(self.live_dir, "jobs.json")
        with open(self.live, "w") as f:
            f.write("[]")

    def run_cli(self, *args, env=None):
        e = dict(os.environ)
        e.pop("JARVIS_CHANNELS_HOME", None)
        e.update(env or {})
        return subprocess.run([sys.executable, SCRIPT, *args], capture_output=True, text=True, env=e)

    def test_is_live_by_folder_name(self):
        self.assertTrue(chm.is_live_jobs_file(self.live))
        self.assertFalse(chm.is_live_jobs_file(os.path.join(self.tmp.name, "jobs.json")))
        self.assertFalse(chm.is_live_jobs_file(os.path.join(self.live_dir, "other.json")))

    def test_is_live_through_symlink(self):
        link = os.path.join(self.tmp.name, "innocent.json")
        os.symlink(self.live, link)
        self.assertTrue(chm.is_live_jobs_file(link))

    def test_is_live_by_env_home(self):
        home = os.path.join(self.tmp.name, "custom")
        os.makedirs(home)
        target = os.path.join(home, "jobs.json")
        self.assertFalse(chm.is_live_jobs_file(target))
        os.environ["JARVIS_CHANNELS_HOME"] = home
        try:
            self.assertTrue(chm.is_live_jobs_file(target))
        finally:
            del os.environ["JARVIS_CHANNELS_HOME"]

    def test_cli_refuses_live_output_and_leaves_it_untouched(self):
        src = os.path.join(self.tmp.name, "in.json")
        with open(src, "w") as f:
            json.dump([], f)
        r = self.run_cli(src, "--out", self.live)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("live", r.stderr)
        self.assertEqual(open(self.live).read(), "[]")

    def test_cli_refuses_same_file(self):
        r = self.run_cli(self.live, "--out", self.live)
        self.assertNotEqual(r.returncode, 0)

    def test_cli_writes_and_reports_every_job(self):
        out = os.path.join(self.tmp.name, "out.json")
        # the main-node scripts of the fixture must be readable, or the run refuses to write
        for rel in (".claude/jarvis/scripts/punto/punto", ".claude/jarvis/scripts/brief-mattutino.sh",
                    ".claude/jarvis/tools/usage-hub/bin/usage-hub.mjs"):
            os.makedirs(os.path.join(self.tmp.name, os.path.dirname(rel)), exist_ok=True)
            open(os.path.join(self.tmp.name, rel), "w").write("#!/bin/sh\necho ok\n")
        r = self.run_cli(FIXTURE, "--out", out, "--report", "--home", self.tmp.name)
        self.assertEqual(r.returncode, 0, r.stderr)
        with open(FIXTURE) as f:
            jobs = json.load(f)
        for j in jobs:
            self.assertIn(j["name"][:20], r.stdout)
        self.assertIn("doubtful:", r.stdout)
        self.assertEqual(len(json.load(open(out))), len(jobs))


def cli(*args):
    e = dict(os.environ)
    e.pop("JARVIS_CHANNELS_HOME", None)
    return subprocess.run([sys.executable, SCRIPT, *args], capture_output=True, text=True, env=e)


class UnreadScript(Base):
    """A main-node job whose script is not on this machine: nothing is written unless forced or overridden."""

    def setUp(self):
        super().setUp()
        self.src = os.path.join(self.home, "in.json")
        self.out = os.path.join(self.home, "out.json")
        job = command_job(["/bin/bash", "$HOME/.claude/jarvis/scripts/gone.sh"], name="gone")
        with open(self.src, "w") as f:
            json.dump([job], f)

    def test_fails_and_writes_nothing(self):
        r = cli(self.src, "--out", self.out, "--home", self.home)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("t-gone", r.stderr)
        self.assertIn("nothing written", r.stderr)
        self.assertFalse(os.path.exists(self.out))
        self.assertFalse(os.path.exists(self.out + ".tmp"))

    def test_force_writes(self):
        r = cli(self.src, "--out", self.out, "--home", self.home, "--force")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.load(open(self.out))[0]["host"], "principale")

    def test_override_settles_it(self):
        ov = os.path.join(self.home, "ov.json")
        with open(ov, "w") as f:
            json.dump({"t-gone": {"host": "principale", "host_reason": "checked by hand"}}, f)
        r = cli(self.src, "--out", self.out, "--home", self.home, "--overrides", ov)
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_present_file_passes(self):
        self.write(".claude/jarvis/scripts/gone.sh", "#!/bin/bash\necho ok\n")
        r = cli(self.src, "--out", self.out, "--home", self.home)
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_mac_job_with_unread_script_does_not_block(self):
        job = command_job(["/bin/bash", "-c", "osascript -e x; $HOME/.claude/jarvis/scripts/gone.sh"], name="macjob")
        with open(self.src, "w") as f:
            json.dump([job], f)
        r = cli(self.src, "--out", self.out, "--home", self.home)
        self.assertEqual(r.returncode, 0, r.stderr)


class CheckRoot(Base):
    """--check-root: what a migrated main-node job needs must exist under the node's home."""

    JOBS = [
        {"id": "j-wrapped", "name": "wrapped", "host": "principale", "run": {
            "kind": "command", "cwd": "$HOME/.claude/jarvis/agents/jarvis",
            "argv": ["$HOME/.topics/agents/jarvis/bin/cron-clean", "Nice", "/bin/bash", "$HOME/.claude/jarvis/scripts/b.sh"]}},
        {"id": "j-inline", "name": "inline", "host": "principale", "run": {
            "kind": "command", "argv": ["/bin/sh", "-lc",
                                        "LOG=$HOME/.cache/never.log; $HOME/.topics/agents/jarvis/bin/cron-clean 'X' "
                                        "python3 -I $HOME/.claude/jarvis/scripts/p.py >> $HOME/.cache/out.log 2>&1"]}},
        {"id": "j-relative", "name": "relative", "host": "principale", "run": {
            "kind": "command", "cwd": "$HOME/.claude/jarvis", "argv": ["node", "tools/x.mjs", "out/report.json"]}},
        {"id": "j-mac", "name": "mac", "host": "mac", "run": {"kind": "command", "argv": ["$HOME/bin/only-mac"]}},
        {"id": "j-agent", "name": "agent", "host": "principale", "run": {"kind": "agent", "prompt": "read $HOME/nope"}},
    ]
    NEEDED = [".claude/jarvis/agents/jarvis/", ".topics/agents/jarvis/bin/cron-clean", ".claude/jarvis/scripts/b.sh",
              ".claude/jarvis/scripts/p.py", ".claude/jarvis/tools/x.mjs"]

    def fill(self, skip=()):
        for rel in self.NEEDED:
            if rel in skip:
                continue
            if rel.endswith("/"):
                os.makedirs(os.path.join(self.home, rel), exist_ok=True)
            else:
                self.write(rel, "x\n")

    def missing(self):
        n, miss = chm.check_root(copy.deepcopy(self.JOBS), self.home)
        self.assertEqual(n, 3)  # the Mac job and the agent are not checked
        return sorted((m[0], m[3][len(self.home) + 1:]) for m in miss)

    def test_empty_home_lists_every_needed_path(self):
        self.assertEqual(self.missing(), sorted([
            ("j-wrapped", ".claude/jarvis/agents/jarvis"), ("j-wrapped", ".topics/agents/jarvis/bin/cron-clean"),
            ("j-wrapped", ".claude/jarvis/scripts/b.sh"), ("j-inline", ".topics/agents/jarvis/bin/cron-clean"),
            ("j-inline", ".claude/jarvis/scripts/p.py"), ("j-relative", ".claude/jarvis"),
            ("j-relative", ".claude/jarvis/tools/x.mjs"),
        ]))

    def test_complete_home_has_nothing_missing(self):
        self.fill()
        self.assertEqual(self.missing(), [])

    def test_each_kind_is_caught_alone(self):
        for rel in self.NEEDED:
            with self.subTest(rel=rel):
                with tempfile.TemporaryDirectory() as h:
                    self.home = h
                    self.fill(skip=(rel,))
                    got = [p for _i, p in self.missing()]
                    self.assertEqual(got and set(got), {rel.rstrip("/")}, got)

    def test_output_and_state_files_are_not_required(self):
        self.fill()
        _n, miss = chm.check_root(copy.deepcopy(self.JOBS), self.home)
        self.assertFalse([m for m in miss if ".cache" in m[3] or "out/report.json" in m[3]])

    def test_cli_exit_codes(self):
        src = os.path.join(self.home, "mig.json")
        with open(src, "w") as f:
            json.dump(self.JOBS, f)
        r = cli(src, "--check-root", self.home)
        self.assertEqual(r.returncode, 1)
        self.assertIn("MISSING j-wrappe", r.stdout)
        self.assertIn("3 principale command jobs, 7 missing paths in 3 jobs", r.stdout)
        self.fill()
        r = cli(src, "--check-root", self.home)
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertIn("0 missing", r.stdout)
        self.assertNotEqual(cli(src, "--check-root", self.home, "--out", src + ".x").returncode, 0)


class Overrides(Base):
    def test_override_by_prefix_wins_and_is_reported(self):
        job = command_job(["node", "x.mjs"], name="n")
        job["id"] = "abcdef12-0000-0000-0000-000000000000"
        r, det = self.one(job, overrides={"abcdef12": {"host": "mac", "host_reason": "manual: needs the Mac screen"}})
        self.assertEqual((r["host"], r["host_reason"]), ("mac", "manual: needs the Mac screen"))
        self.assertTrue(det[3])

    def test_unknown_override_id_fails(self):
        with self.assertRaises(SystemExit):
            self.one(command_job(["node", "x.mjs"]), overrides={"zzzzzzzz": {"host": "mac"}})

    def test_bad_host_in_override_file_fails(self):
        p = os.path.join(self.home, "ov.json")
        with open(p, "w") as f:
            json.dump({"abcdef12": {"host": "laptop"}}, f)
        with self.assertRaises(SystemExit):
            chm.load_overrides(p)


class LocalOnlyFolders(Base):
    """Folders that no repo brings to another node: a script that lives there pins its job to the Mac."""

    def test_script_in_the_runtime_state_folder_stays_on_the_mac(self):
        self.write(".claude/jarvis/state/once/merge.sh", "#!/bin/bash\necho hi\n")
        j, (host, reason, _d, _o) = self.one(command_job(["bash", "$HOME/.claude/jarvis/state/once/merge.sh"]))
        self.assertEqual(host, "mac")
        self.assertIn("state", reason)

    def test_state_file_as_data_does_not_pin(self):
        j, (host, _r, _d, _o) = self.one(command_job(["jq", ".", "$HOME/.claude/jarvis/state/x.json"]))
        self.assertEqual(host, "principale")

    def test_dot_agents_is_not_synced(self):
        self.write(".agents/skills/x/run", "#!/usr/bin/env python3\nprint(1)\n")
        j, (host, reason, _d, _o) = self.one(command_job(["sh", "-lc", "python3 -I $HOME/.agents/skills/x/run"]))
        self.assertEqual(host, "mac")
        self.assertIn(".agents", reason)


class PortableRewrites(Base):
    """Two facts a job can be moved by: a month offset of BSD date written so that both systems run it, and a ~/bin
    script that the agents repo now carries (the repo copy says `replaces ~/bin/NAME`)."""

    def test_a_bsd_month_offset_becomes_bsd_then_gnu_and_runs_on_the_main_node(self):
        cmd = 'out=$("$HOME/.claude/jarvis/scripts/f.sh" "$(date -v-1m +%Y-%m)" --invia 2>&1); exit $?'
        self.write(".claude/jarvis/scripts/f.sh", "#!/bin/sh\necho ok\n")
        j, (host, reason, _d, _o) = self.one(command_job(["bash", "-lc", cmd]))
        self.assertEqual(host, "principale", reason)
        self.assertIn('$(date -v-1m +%Y-%m 2>/dev/null || date -d "$(date +%Y-%m-15) -1 month" +%Y-%m)', j["run"]["argv"][2])
        # the rewritten text gives the previous month with GNU date too (the 15th keeps "-1 month" off month ends)
        out = subprocess.run(["bash", "-c", 'echo "$(date -v-1m +%Y-%m 2>/dev/null || date -d "$(date +%Y-%m-15) -1 month" +%Y-%m)"'],
                             capture_output=True, text=True).stdout.strip()
        self.assertRegex(out, r"^\d{4}-\d{2}$")

    def test_a_day_offset_or_a_format_with_the_day_stays_mac(self):
        for cmd in ['echo "$(date -v-1d +%F)"', 'echo "$(date -v-1m +%Y-%m-%d)"']:
            j, (host, reason, _d, _o) = self.one(command_job(["sh", "-c", cmd]))
            self.assertEqual(host, "mac", cmd)
            self.assertIn("date -v", reason)

    def test_a_bin_script_the_agents_repo_replaces_runs_from_the_repo(self):
        self.write(".topics/agents/jarvis/bin/intake", "#!/usr/bin/env python3\n# jarvis-host: portable (replaces ~/bin/intake)\nprint(1)\n")
        j, (host, reason, _d, _o) = self.one(command_job(["$HOME/.topics/agents/jarvis/bin/cron-clean", "x", "$HOME/bin/intake"]))
        self.assertEqual(host, "principale", reason)
        self.assertEqual(j["run"]["argv"][2], "$HOME/.topics/agents/jarvis/bin/intake")

    def test_a_bin_script_with_no_replacement_stays_on_the_mac(self):
        self.write(".topics/agents/jarvis/bin/intake", "#!/usr/bin/env python3\nprint(1)\n")  # same name, no claim
        j, (host, _r, _d, _o) = self.one(command_job(["$HOME/bin/intake"]))
        self.assertEqual(host, "mac")
        self.assertEqual(j["run"]["argv"][0], "$HOME/bin/intake")


class AgentPaths(Base):
    """An agent prompt is judged like a command job: the home paths it cites, through path_verdict."""

    def host(self, prompt, **kw):
        r, (_h, _r, doubts, _o) = self.one(agent_job(prompt), **kw)
        return r["host"], r.get("host_reason", ""), doubts

    def test_project_checkout_in_a_prompt_is_mac(self):
        h, why, _d = self.host("Leggi ~/Projects/Clienti/leads/CALENDARIO.md e seguilo.")
        self.assertEqual(h, "mac")
        self.assertIn("~/Projects", why)

    def test_several_project_checkouts(self):
        h, why, _d = self.host("Fonti: ~/Projects/A/one, ~/Projects/B/two e $HOME/Projects/C.")
        self.assertEqual(h, "mac")

    def test_a_sentence_dot_after_a_tool_still_ends_its_name(self):
        h, why, _d = self.host("Usa lo strumento ~/bin/iphone-agente.")
        self.assertEqual(h, "mac")
        self.assertIn("iphone-agente", why)

    def test_a_dot_that_goes_on_with_the_name_is_another_file(self):
        h, _w, _d = self.host("Leggi lo stato in ~/.claude/jarvis/state/backup-mac.json e riassumi.")
        self.assertEqual(h, "principale")

    def test_the_service_folder_under_library_is_mac(self):
        h, why, _d = self.host("Conta i turni nel DB ~/Library/Application Support/jarvis-channels/channels.sqlite.")
        self.assertEqual(h, "mac")
        self.assertIn("~/Library", why)

    def test_the_service_binary_in_a_prompt_is_mac_too(self):
        # a command job gets the binary rewritten to its bare name; a prompt is never rewritten, so the path is the Mac's
        h, why, _d = self.host("Installa ~/Library/Application Support/jarvis-channels/jarvis-channels e riavvia.")
        self.assertEqual(h, "mac")
        self.assertIn("~/Library", why)

    def test_running_a_script_of_the_local_state_folder_is_mac(self):
        h, why, _d = self.host("1) Esegui: python3 -I ~/.claude/jarvis/state/registro/giro.py 20 out")
        self.assertEqual(h, "mac")
        self.assertIn("stato locale", why)

    def test_a_folder_outside_the_synced_ones_is_mac_and_doubtful(self):
        h, why, doubts = self.host("Aggiorna ~/.claude/projects/x/memory/note.md con l'esito.")
        self.assertEqual(h, "mac")
        self.assertTrue(any(".claude" in d for d in doubts), doubts)

    def test_a_path_in_a_prohibition_is_only_doubtful(self):
        h, _w, doubts = self.host("Non toccare mai ~/Projects/Clienti/x.")
        self.assertEqual(h, "principale")
        self.assertTrue(any("divieto" in d for d in doubts), doubts)

    def test_synced_paths_keep_it_on_the_main_node(self):
        h, _w, _d = self.host("Chiudi la card con ~/.claude/jarvis/scripts/board-card e $HOME/.topics/agents/jarvis/bin/x.")
        self.assertEqual(h, "principale")

    def test_an_override_settles_an_agent_too(self):
        job = agent_job("Leggi ~/Projects/A/x.md")
        job["id"] = "dddd4444-0000-0000-0000-000000000000"
        r, det = self.one(job, overrides={"dddd4444": {"host": "principale", "host_reason": "the node has that checkout"}})
        self.assertEqual(r["host"], "principale")


class CitedPaths(Base):
    """--check-root --cited: the home paths an argument or a main-node prompt names must exist on the node."""

    JOBS = [
        {"id": "c-arg", "name": "arg", "host": "principale", "run": {
            "kind": "command", "argv": ["jq", ".", "$HOME/.topics/agents/jarvis/privato/state.json"]}},
        {"id": "c-sh", "name": "sh", "host": "principale", "run": {
            "kind": "command", "argv": ["sh", "-c", "cd $HOME/.topics/agents/jarvis/lavori/x; echo ok > $HOME/.cache/out"]}},
        {"id": "c-agent", "name": "agent", "host": "principale", "run": {
            "kind": "agent", "prompt": "Leggi ~/.topics/agents/jarvis/prompts/p.md. Scrivi in ~/.cache/<id>/AAAA-MM-GG.md."}},
        {"id": "c-mac", "name": "mac", "host": "mac", "run": {"kind": "agent", "prompt": "Leggi ~/Projects/x"}},
    ]

    def test_cited_paths_are_required_only_with_the_flag(self):
        self.assertEqual(chm.check_root(copy.deepcopy(self.JOBS), self.home)[1], [])
        n, miss = chm.check_root(copy.deepcopy(self.JOBS), self.home, cited=True)
        self.assertEqual(n, 3)
        got = sorted((m[0], m[3][len(self.home) + 1:]) for m in miss)
        self.assertEqual(got, [("c-agent", ".topics/agents/jarvis/prompts/p.md"),
                               ("c-arg", ".topics/agents/jarvis/privato/state.json"),
                               ("c-sh", ".topics/agents/jarvis/lavori/x")])
        for rel in (".topics/agents/jarvis/prompts/p.md", ".topics/agents/jarvis/privato/state.json"):
            self.write(rel, "x\n")
        os.makedirs(os.path.join(self.home, ".topics/agents/jarvis/lavori/x"))
        self.assertEqual(chm.check_root(copy.deepcopy(self.JOBS), self.home, cited=True)[1], [])



class SpentOnce(Base):
    """A paused one-shot job whose time is past never runs again: the node needs nothing it cites."""

    def job(self, at, paused=True):
        return {"id": "o-" + at[:4], "name": "once", "host": "principale", "paused": paused,
                "schedule": {"kind": "at", "at": at},
                "run": {"kind": "agent", "prompt": "Scrivi ~/.topics/agents/jarvis/workspace/esito.txt"}}

    def test_a_spent_one_shot_is_not_checked_and_a_live_one_is(self):
        spent = self.job("2020-01-01T00:00:00+00:00")
        n, miss = chm.check_root([spent], self.home, cited=True)
        self.assertEqual((n, miss), (0, []))
        for live in (self.job("2999-01-01T00:00:00+00:00"), self.job("2020-01-01T00:00:00+00:00", paused=False)):
            n, miss = chm.check_root([live], self.home, cited=True)
            self.assertEqual(n, 1)
            self.assertEqual(len(miss), 1)


class CitedFiles(Base):
    """An agent that follows a file its prompt cites (the quote draft: «Esegui il brief in .../BRIEF.md») does what the
    file says: the same path and tool rules apply to its text. A path the manifest of the main jobs carries to the node
    (repo/dir/file lines) does not pin it to the Mac."""

    BRIEF = ".topics/agents/jarvis/lavori/prev-acme-0112/BRIEF.md"
    PROMPT = "Esegui per intero il brief in ~/.topics/agents/jarvis/lavori/prev-acme-0112/BRIEF.md (leggilo prima di tutto)."
    BODY = ("1. Coerenza coi preventivi in ~/Projects/Agenzia/Sito/example-site/src/data/offerta/ (git show origin/main:...).\n"
            "3. Modello: ~/.topics/agents/jarvis/lavori/chiamaspecchia/fill.py. Esporta PDF (soffice headless).\n")

    def manifest(self, text):
        p = os.path.join(self.home, "manifest.txt")
        with open(p, "w") as f:
            f.write(text)
        return p

    def host(self, **kw):
        r, (_h, _r, doubts, _o) = self.one(agent_job(self.PROMPT), **kw)
        return r["host"], r.get("host_reason", ""), doubts

    def test_a_project_checkout_cited_by_the_brief_pins_the_job_without_the_manifest(self):
        self.write(self.BRIEF, self.BODY)
        h, why, _d = self.host()
        self.assertEqual(h, "mac")
        self.assertIn("BRIEF.md", why)
        self.assertIn("~/Projects", why)

    def test_the_repo_line_of_the_manifest_keeps_it_on_the_main_node(self):
        self.write(self.BRIEF, self.BODY)
        m = self.manifest("repo    $HOME/Projects/Agenzia/Sito/example-site\nfile?   $HOME/.topics/agents/jarvis/lavori/chiamaspecchia/fill.py\n")
        h, why, _d = self.host(manifest=m)
        self.assertEqual((h, why), ("principale", ""))

    def test_dir_and_file_lines_with_a_pattern_travel_too(self):
        chm.TRAVELS[:] = chm.read_travels(self.manifest("dir?  $HOME/Projects/A/*/data/\nfile  $HOME/Projects/B/x.json\n"))
        self.assertTrue(chm.travels("Projects/A/site/data/offer.ts"))
        self.assertTrue(chm.travels("Projects/B/x.json"))
        self.assertFalse(chm.travels("Projects/B/y.json"))
        self.assertFalse(chm.travels("Projects/A/site/other.ts"))
        chm.TRAVELS[:] = []

    def test_a_macos_tool_in_the_brief_still_pins_it(self):
        self.write(self.BRIEF, self.BODY + "4. Avvisa con osascript -e 'display notification \"x\"'.\n")
        m = self.manifest("repo    $HOME/Projects/Agenzia/Sito/example-site\n")
        h, why, _d = self.host(manifest=m)
        self.assertEqual(h, "mac")
        self.assertIn("osascript", why)

    def test_a_citation_in_a_prohibition_of_the_brief_is_only_doubtful(self):
        self.write(self.BRIEF, "Non toccare mai ~/Projects/Clienti/x.\n")
        h, _w, doubts = self.host()
        self.assertEqual(h, "principale")
        self.assertTrue(any("BRIEF.md" in d and "divieto" in d for d in doubts), doubts)

    def test_check_root_cited_requires_what_the_brief_cites(self):
        jobs = [{"id": "q-1", "name": "Bozza di preventivo", "host": "principale",
                 "run": {"kind": "agent", "prompt": self.PROMPT}}]
        self.write(self.BRIEF, self.BODY)
        n, miss = chm.check_root(copy.deepcopy(jobs), self.home, cited=True)
        got = sorted((m[2], m[3][len(self.home) + 1:]) for m in miss)
        self.assertEqual(got, [("cited in BRIEF.md", ".topics/agents/jarvis/lavori/chiamaspecchia/fill.py"),
                               ("cited in BRIEF.md", "Projects/Agenzia/Sito/example-site/src/data/offerta/")])
        self.write(".topics/agents/jarvis/lavori/chiamaspecchia/fill.py", "import docx\n")
        os.makedirs(os.path.join(self.home, "Projects/Agenzia/Sito/example-site/src/data/offerta"))
        self.assertEqual(chm.check_root(copy.deepcopy(jobs), self.home, cited=True)[1], [])

    def test_cli_manifest_flag(self):
        self.write(self.BRIEF, self.BODY)
        src, out = os.path.join(self.home, "in.json"), os.path.join(self.home, "out.json")
        with open(src, "w") as f:
            json.dump([agent_job(self.PROMPT)], f)
        m = self.manifest("repo $HOME/Projects/Agenzia/Sito/example-site\nfile? $HOME/.topics/agents/jarvis/lavori/chiamaspecchia/fill.py\n")
        for extra, want in (([], "mac"), (["--manifest", m], "principale")):
            r = subprocess.run([sys.executable, SCRIPT, src, "--out", out, "--home", self.home] + extra,
                               capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            with open(out) as f:
                self.assertEqual(json.load(f)[0]["host"], want, extra)


if __name__ == "__main__":
    unittest.main(verbosity=1)
