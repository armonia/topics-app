"""Merge the Harbor trials of the two arms into bench/results/terminal-bench-pilot-*.json.

Usage: aggregate.py <jobs dir>[,<jobs dir>...] <out json> <model> <effort> <dataset>

With several jobs dirs (one run-pilot.sh run each, same tasks) every dir is one
sample: per task and arm `passed` counts the samples that passed out of `of`,
tokens are summed over the samples, and a task is complete only when both arms
have all of them.

Per task and arm: passed (reward == 1), tokens as Harbor's AgentContext holds
them (n_input_tokens = input + cache read + cache write, n_cache_tokens = cache
read, n_output_tokens), the exception if any, and an `infra` flag for failures
that are not the model's answer (container or harness errors, a provider error
that ended the Topics turn, Claude Code API retries). Pass rate and token sums
are computed over the tasks both arms completed.
"""
import datetime
import glob
import json
import os
import sys

jobs, out, model, effort, dataset = sys.argv[1:6]
# Harness or environment failures. AgentTimeoutError is the task's own time
# limit, scored as a fail like the official leaderboard does.
INFRA_EXCEPTIONS = {"RuntimeError", "EnvironmentStartTimeoutError", "DockerError", "AgentSetupTimeoutError"}


def read_trial(path):
    r = json.load(open(path))
    trial_dir = os.path.dirname(path)
    agent = r.get("agent_result") or {}
    meta = agent.get("metadata") or {}
    exc = (r.get("exception_info") or {}).get("exception_type")
    reward = ((r.get("verifier_result") or {}).get("rewards") or {}).get("reward")
    infra = []
    if exc in INFRA_EXCEPTIONS:
        infra.append(f"exception:{exc}")
    if meta.get("turnEnd") == "error":
        infra.append(f"topics-turn-error:{meta.get('turnCause')}")
    if meta.get("error"):
        infra.append("topics-driver-error")
    cc_log = os.path.join(trial_dir, "agent", "claude-code.txt")
    if os.path.exists(cc_log):
        retries = sum(1 for ln in open(cc_log, errors="replace") if '"subtype":"api_retry"' in ln)
        if retries:
            infra.append(f"claude-code-api-retries:{retries}")
    return r.get("task_name"), {
        "passed": reward == 1,
        "reward": reward,
        "input_tokens": agent.get("n_input_tokens") or 0,
        "cache_read_tokens": agent.get("n_cache_tokens") or 0,
        "output_tokens": agent.get("n_output_tokens") or 0,
        "exception": exc,
        "infra": infra,
        # How the Topics turn ended (end_turn, max_tokens, error...); None for Claude Code.
        "turn_end": meta.get("turnEnd"),
    }


dirs = jobs.split(",")


def read_arm(root, arm):
    rows = {}
    for f in sorted(glob.glob(f"{root}/{arm}/**/result.json", recursive=True)):
        if os.path.basename(os.path.dirname(f)).count("__") != 1:
            continue  # job-level result.json, not a trial
        name, row = read_trial(f)
        if name:
            rows[name] = row
    return rows


def merge(samples):
    """One row for a task over its samples; a single sample stays as it is."""
    if len(dirs) == 1:
        return samples[0]
    return {
        "passed": sum(s["passed"] for s in samples),
        "of": len(samples),
        **{k: sum(s[k] for s in samples) for k in ("input_tokens", "cache_read_tokens", "output_tokens")},
        "infra": sorted({flag for s in samples for flag in s["infra"]}),
        "samples": samples,
    }


arms = {}
for arm in ("topics", "claude-code"):
    per_dir = [read_arm(d, arm) for d in dirs]
    names = set.intersection(*(set(rows) for rows in per_dir))
    arms[arm] = {name: merge([rows[name] for rows in per_dir]) for name in sorted(names)}

planned = []
for d in dirs:
    tasks_file = os.path.join(d, "tasks.txt")
    if os.path.exists(tasks_file):
        planned += [t for t in open(tasks_file).read().split() if t not in planned]
common = sorted(set(arms["topics"]) & set(arms["claude-code"]))


def summary(rows):
    n = len(common) * len(dirs)
    return {
        "passed": sum(rows[t]["passed"] for t in common),
        "of": n,
        "pass_rate": round(sum(rows[t]["passed"] for t in common) / n, 4) if n else None,
        "input_tokens": sum(rows[t]["input_tokens"] for t in common),
        "cache_read_tokens": sum(rows[t]["cache_read_tokens"] for t in common),
        "output_tokens": sum(rows[t]["output_tokens"] for t in common),
        "tasks_with_infra_flags": sorted(t for t in common if rows[t]["infra"]),
    }


quota_max = None
vals = [json.loads(ln.split(" ", 1)[1])
        for d in dirs if os.path.exists(os.path.join(d, "quota.log"))
        for ln in open(os.path.join(d, "quota.log")) if " {" in ln]
if vals:
    quota_max = {"fiveHour": max(v["fiveHour"] for v in vals), "weekly": max(v["weekly"] for v in vals)}

json.dump({
    "schema": "bench-terminal-bench-pilot-v1",
    "measured_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    "dataset": dataset, "model": model, "effort": effort,
    "max_output_tokens_per_call": int(os.environ.get("TOPICS_BENCH_MAX_TOKENS") or 0) or None,
    "samples": len(dirs),
    "tasks_planned": planned, "tasks": common, "n_tasks": len(common),
    "tasks_missing": sorted(set(planned) - set(common)),
    "token_definition": "input_tokens = input + cache read + cache write (Harbor n_input_tokens), "
                        "cache_read_tokens = Harbor n_cache_tokens, output_tokens = Harbor n_output_tokens; "
                        "a stream cut before its usage frame counts zero",
    "quota_max_observed_pct": quota_max,
    "topics": {**summary(arms["topics"]), "per_task": arms["topics"]},
    "claude_code": {**summary(arms["claude-code"]), "per_task": arms["claude-code"]},
    "regenerate": "bash bench/terminal-bench/run-pilot.sh  (env in bench/terminal-bench/README.md)",
    # What run-pilot.sh runs for every task of tasks_planned, one line per arm.
    "harbor_commands": {
        arm: f"harbor run -d {dataset} -i <task> -n 1 -y -q -o <jobs>/{arm}/<task> "
             f"-m anthropic/{model} --effort {effort} -a {agent_arg}"
        for arm, agent_arg in (("topics", "topics_agent:TopicsNativeAgent"), ("claude-code", "claude-code"))
    },
}, open(out, "w"), indent=2)
