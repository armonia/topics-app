"""python3 -m unittest discover -s bench/terminal-bench   (no Harbor, no model, no container)"""
import json
import os
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
# The adapter imports Harbor, which only the machine that runs a round has.
for name, attrs in {"harbor": {}, "harbor.agents": {}, "harbor.agents.base": {"BaseAgent": object},
                    "harbor.agents.capabilities": {"AgentCapabilities": lambda **k: k}}.items():
    sys.modules.setdefault(name, types.ModuleType(name)).__dict__.update(attrs)

import aggregate  # noqa: E402
import fake_model  # noqa: E402
import round_rules as rules  # noqa: E402
import topics_agent  # noqa: E402


def put_trial(root, sample, task, arm, *, reward=None, exc=None, tokens=None, meta=None, secs=60, stamp="2027-01-02__10-00-00"):
    folder = Path(root) / f"s{sample}" / arm / task / stamp / f"{task}__abc"
    folder.mkdir(parents=True)
    # What Harbor writes for the job, one level up: it is no trial.
    (folder.parent / "result.json").write_text(json.dumps({"id": "job", "stats": {}}))
    agent = {"metadata": {**({"arm": arm.removeprefix("topics-")} if arm.startswith("topics") else {}), **(meta or {})}}
    if tokens:
        agent |= dict(zip(("n_input_tokens", "n_cache_tokens", "n_output_tokens"), tokens))
    (folder / "result.json").write_text(json.dumps({
        "task_name": task, "started_at": stamp, "agent_result": agent,
        "verifier_result": None if reward is None else {"rewards": {"reward": reward}},
        "exception_info": exc and {"exception_type": exc},
        "agent_execution": secs and {"started_at": "2027-01-02T10:00:00Z", "finished_at": f"2027-01-02T10:{secs // 60:02}:{secs % 60:02}Z"}}))


class Brake(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = tmp.name

    def ask(self, weekly, five=10, limit=5):
        text = weekly if isinstance(weekly, str) else json.dumps({"fiveHour": five, "weekly": weekly})
        return rules.brake(self.root, text, 80, limit, os.path.join(self.root, "STOP"))

    def test_the_round_stops_on_its_own_points(self):
        self.assertIsNone(self.ask(40))
        self.assertIsNone(self.ask(45))
        self.assertIn("round used 5.1", self.ask(45.1))

    def test_a_resumed_round_keeps_its_start(self):
        self.ask(40)
        self.ask(44)
        # Another process, the same folder.
        self.assertIn("round used 6", self.ask(46))

    def test_a_new_week_does_not_give_the_points_back(self):
        self.ask(70)
        self.ask(74)
        self.assertIn("round used 6", self.ask(2))

    def test_the_plan_limit_looks_at_both_windows(self):
        self.assertIn("plan at 81%", self.ask(20, five=81))
        self.assertIsNone(self.ask(20, five=80))
        self.assertIn("plan at 90%", self.ask(90, limit=100))

    def test_unreadable_quota_stops(self):
        for text in ("", "null", "{}", "oops", '{"fiveHour": 1}', '{"fiveHour": null, "weekly": 3}', '{"fiveHour": NaN, "weekly": 3}',
                     '{"fiveHour": "9", "weekly": 3}', '{"fiveHour": -1, "weekly": 3}'):
            self.assertEqual(self.ask(text), "quota unreadable", text)

    def test_stop_file(self):
        Path(self.root, "STOP").touch()
        self.assertEqual(self.ask(1), "stop file")


class Resume(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = tmp.name

    def test_only_what_is_over_is_skipped(self):
        arms = ["passed", "failed", "timed-out", "cut", "broken", "no-setup", "never"]
        put_trial(self.root, 1, "t", "passed", reward=1)
        put_trial(self.root, 1, "t", "failed", reward=0)
        put_trial(self.root, 1, "t", "timed-out", exc="AgentTimeoutError")
        put_trial(self.root, 1, "t", "cut", exc="CancelledError")
        put_trial(self.root, 1, "t", "broken", exc="RuntimeError")
        put_trial(self.root, 1, "t", "no-setup", exc="NonZeroAgentExitCodeError", secs=None)
        self.assertEqual(rules.pending(self.root, 1, "t", arms), ["cut", "broken", "no-setup", "never"])
        self.assertEqual(rules.pending(self.root, 2, "t", arms), arms)

    def test_a_result_cut_in_half_is_not_a_result(self):
        put_trial(self.root, 1, "t", "chat", reward=1)
        next(Path(self.root).glob("s1/chat/t/*/t__*/result.json")).write_text('{"task_na')
        self.assertEqual(rules.pending(self.root, 1, "t", ["chat"]), ["chat"])


class Count(unittest.TestCase):
    def test_every_number_says_its_trials(self):
        with tempfile.TemporaryDirectory() as root:
            Path(root, "tasks.txt").write_text("a\nb\n")
            put_trial(root, 1, "a", "topics-card", reward=1, tokens=(1000, 900, 50), secs=60, meta={"delivered": True, "carried": 2})
            put_trial(root, 1, "b", "topics-card", reward=0, secs=120)  # no count: not zero
            put_trial(root, 1, "a", "claude-code", reward=0, exc="RuntimeError")
            put_trial(root, 1, "a", "claude-code", reward=1, tokens=(500, 100, 10), stamp="2027-01-02__11-00-00")
            put_trial(root, 1, "b", "claude-code", reward=1, tokens=(500, 100, 10))
            put_trial(root, 2, "a", "claude-code", reward=1, tokens=(9, 9, 9))  # no card beside it
            result = aggregate.aggregate(root, ["topics-card", "claude-code"], 2)
        card, bare = result["arms"]["topics-card"], result["arms"]["claude-code"]
        self.assertEqual(card["passed"], {"value": 1, "n": 2})
        self.assertEqual(card["input_tokens"], {"value": 1000, "n": 1})
        self.assertEqual(card["cache_read_share"], {"value": 0.9, "n": 1})
        self.assertEqual(card["seconds_median"], {"value": 90, "n": 2})
        self.assertEqual((bare["passed"], bare["input_tokens"]), ({"value": 2, "n": 2}, {"value": 1000, "n": 2}))
        self.assertEqual((result["cells_planned"], result["cells_compared"]), (4, 2))
        self.assertEqual(result["left_out"], ["a s2: topics-card", "b s2: topics-card, claude-code"])
        self.assertIn("| topics-card | 1 of 2 | 1,000 (1) | 50 (1) | 90.0% (1) | 90 s (2) | 0 (2) |", aggregate.table(result))

    def test_a_provider_failure_is_flagged_and_still_counts(self):
        r = aggregate.row({"agent_result": {"metadata": {"arm": "chat", "turnEnd": "error", "turnCause": "401"}},
                           "verifier_result": {"rewards": {"reward": 0}}})
        self.assertEqual((r["passed"], r["infra"]), (False, ["topics-turn-error:401"]))

    def test_an_error_names_the_harness_it_comes_from(self):
        for meta, flag in (({"arm": "card", "error": "x"}, "topics-driver-error"), ({"model": "m", "error": "x"}, "agent-error")):
            self.assertEqual(aggregate.row({"agent_result": {"metadata": meta}})["infra"], [flag])


class Adapter(unittest.TestCase):
    def test_channel_instructions(self):
        text = topics_agent.channel_instructions()
        self.assertEqual(len(text), 67_000)
        self.assertEqual(text, topics_agent.channel_instructions())
        self.assertEqual(len(set(text.splitlines())), len(text.splitlines()) - 1)  # two blank lines

    def test_no_endpoint_no_run(self):
        with self.assertRaises(ValueError):
            topics_agent.server_env("chat", "")
        with self.assertRaises(ValueError):
            topics_agent.server_env("cards", "http://x")

    def test_the_bundle_is_built_for_the_folder_it_is_unpacked_in(self):
        self.assertIn(f"\nROOT={topics_agent.ROOT} ", (HERE / "make-bundle.sh").read_text())

    def test_only_a_card_runs_on_a_server_that_is_not_quiet(self):
        self.assertEqual({a: topics_agent.server_env(a, "http://x").get("TOPICS_QUIET") for a in topics_agent.ARMS},
                         {"chat": "1", "channel": "1", "card": None})


class Round(unittest.TestCase):
    """run-round.sh itself, with a `harbor` that writes a result and costs nothing."""

    HARBOR = """#!/usr/bin/env python3
import json, os, sys, time
a = sys.argv
arg = lambda f: a[a.index(f) + 1]
with open(os.environ["CALLS"], "a") as f: f.write(" ".join(a[1:]) + "\\n")
d = os.path.join(arg("-o"), f"{time.time_ns()}", arg("-i") + "__x"); os.makedirs(d)
json.dump({"task_name": arg("-i"), "started_at": d, "verifier_result": {"rewards": {"reward": 1}}, "agent_result": {}}, open(d + "/result.json", "w"))
"""

    def setUp(self):
        if subprocess.run(["bash", "-c", "(( BASH_VERSINFO[0] >= 4 ))"]).returncode:
            self.skipTest("run-round.sh needs bash 4: the node has it, a Mac does not")
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "bin").mkdir()
        (self.root / "bin/harbor").write_text(self.HARBOR)
        (self.root / "bin/harbor").chmod(0o755)
        for task in ("b", "a"):
            (self.root / "tasks" / task).mkdir(parents=True)

    def run_round(self, *readings, **env):
        """Each reading is what QUOTA_COMMAND prints next; the last one repeats."""
        feed = self.root / "feed"
        feed.write_text("".join(f"{r}\n" for r in readings))
        quota = self.root / "bin/quota"
        quota.write_text(f"#!/bin/bash\nhead -n1 {feed}\n[ $(wc -l < {feed}) -le 1 ] || {{ tail -n +2 {feed} > {feed}.t && mv {feed}.t {feed}; }}\n")
        quota.chmod(0o755)
        calls = self.root / "calls"
        calls.write_text("")
        done = subprocess.run(["bash", HERE / "run-round.sh"], capture_output=True, text=True, env={
            **os.environ, "PATH": f"{self.root}/bin:{os.environ['PATH']}", "CALLS": str(calls), "QUOTA_COMMAND": str(quota),
            "BENCH_ROUND": "r", "BENCH_JOBS": str(self.root / "jobs"), "BENCH_DATASET": str(self.root / "tasks"),
            "ROUND_QUOTA_MAX": "5", "BENCH_ARMS_AT_ONCE": "4", **env})
        return done, calls.read_text().splitlines()

    def test_stops_then_resumes_what_is_left(self):
        low, high = '{"fiveHour":1,"weekly":10}', '{"fiveHour":1,"weekly":16}'
        done, calls = self.run_round(low, high)
        self.assertEqual((done.returncode, len(calls)), (3, 4), done.stderr)
        self.assertIn("round used 6 points", done.stderr)
        self.assertTrue(all("-i a " in c for c in calls))
        self.assertEqual(sum("--ak arm=card" in c for c in calls), 1)
        done, calls = self.run_round(high, ROUND_QUOTA_MAX="9")
        self.assertEqual((done.returncode, len(calls)), (0, 4), done.stderr)
        self.assertTrue(all("-i b " in c for c in calls))
        self.assertIn("2 of 2 task samples", done.stdout)
        self.assertEqual(self.run_round(high, ROUND_QUOTA_MAX="9")[1], [])

    def test_the_other_arms_run_with_their_own_agent(self):
        done, calls = self.run_round('{"fiveHour":1,"weekly":1}', BENCH_ARMS="jcode codex", BENCH_TASK_LIST="a", TOPICS_BENCH_MODEL="m")
        self.assertEqual((done.returncode, len(calls)), (0, 2), done.stderr)
        self.assertEqual(sum("-m anthropic/m" in c and "-a jcode_agent:JcodeAgent" in c for c in calls), 1)
        self.assertEqual(sum("-m openai/m" in c and "-a codex" in c for c in calls), 1)

    def test_nothing_starts_without_a_quota_or_with_a_stop_file(self):
        done, calls = self.run_round("nothing")
        self.assertEqual((done.returncode, calls), (3, []))
        self.assertIn("quota unreadable", done.stderr)
        (self.root / "jobs/r/STOP").touch()
        done, calls = self.run_round('{"fiveHour":1,"weekly":1}')
        self.assertEqual((done.returncode, calls), (3, []))
        self.assertIn("stop file", done.stderr)


class FakeModel(unittest.TestCase):
    def test_a_card_is_written_committed_and_delivered(self):
        body = {"model": "m", "tools": [{"name": "bash"}, {"name": "mcp__topics__update_task"}],
                "messages": [{"role": "user", "content": "You are the exclusive owner of task `t-1` on this board"}]}
        names = []
        for n in range(4):
            message = fake_model.answer(body)
            names.append(message["content"][0].get("name"))
            body["messages"].append({"role": "user", "content": [{"type": "tool_result", "tool_use_id": str(n)}]})
        self.assertEqual(names, ["bash", "bash", "mcp__topics__update_task", None])
        self.assertEqual(message["stop_reason"], "end_turn")


if __name__ == "__main__":
    unittest.main()
