"""The parts of a round that decide something: the quota brake, what is left to
run, and whether a trial is over. run-round.sh calls it; test_round.py tests it.

  round_rules.py brake <round dir> <quota max> <round quota max> <stop file>   (quota JSON on stdin)
  round_rules.py pending <round dir> <sample> <task> <arm>...
"""
from __future__ import annotations

import glob
import json
import math
import os
import sys

# Failures of the harness or of the machine, not of the agent. AgentTimeoutError
# is the task's own time limit, scored as a fail like the official leaderboard does.
INFRA_EXCEPTIONS = {"RuntimeError", "EnvironmentStartTimeoutError", "DockerError", "AgentSetupTimeoutError"}
CUT = {"CancelledError", "KeyboardInterrupt"}


def read_quota(text: str) -> dict | None:
    """{"fiveHour": pct, "weekly": pct}, or None when it is anything else."""
    try:
        d = json.loads(text)
        out = {k: d[k] for k in ("fiveHour", "weekly")}
    except (ValueError, KeyError, TypeError):
        return None
    ok = all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) and v >= 0 for v in out.values())
    return out if ok else None


def spend(state: dict | None, weekly: float) -> dict:
    """Points of the week gone since the first reading of the round.

    A reading below the last one is a new week (or another account): all of it
    counts. The plan has one meter, so what others use meanwhile counts too: the
    round stops early, never late.
    """
    if state is None:
        return {"start": weekly, "last": weekly, "spent": 0.0}
    grown = weekly - state["last"]
    return {**state, "last": weekly, "spent": round(state["spent"] + (grown if grown >= 0 else weekly), 3)}


def brake(root: str, text: str, quota_max: float, round_max: float, stop_file: str) -> str | None:
    """Why the next group must not start, or None. What the round has used lives in its folder, so a resumed one keeps it."""
    if os.path.exists(stop_file):
        return "stop file"
    quota = read_quota(text)
    if quota is None:
        return "quota unreadable"
    path, state = os.path.join(root, "quota-round.json"), None
    if os.path.exists(path):
        with open(path) as f:
            state = json.load(f)
    state = spend(state, quota["weekly"])
    with open(path + ".tmp", "w") as f:
        json.dump(state, f)
    os.replace(path + ".tmp", path)
    worst = max(quota["fiveHour"], quota["weekly"])
    if worst > quota_max:
        return f"plan at {worst:g}%, limit {quota_max:g}%"
    if state["spent"] > round_max:
        return f"round used {state['spent']:g} points of the week, limit {round_max:g}"
    return None


def trials(root: str, sample: int, task: str, arm: str) -> list[dict]:
    """The results of one cell, oldest first. The job's own result.json is not one."""
    out = []
    for path in glob.glob(os.path.join(glob.escape(os.path.join(root, f"s{sample}", arm, task)), "*", "*__*", "result.json")):
        try:
            with open(path) as f:
                r = json.load(f)
        except ValueError:
            continue  # cut while it was being written
        if "task_name" in r:
            out.append({**r, "path": path})
    return sorted(out, key=lambda r: r.get("started_at") or "")


def broken(trial: dict) -> bool:
    """The harness or the machine failed: a known exception, or any before the agent had started."""
    exc = (trial.get("exception_info") or {}).get("exception_type")
    return exc is not None and (exc in INFRA_EXCEPTIONS | CUT or not trial.get("agent_execution"))


def over(trial: dict) -> bool:
    """Checked, or failed by the agent. A cut trial and one the machine broke run again."""
    if ((trial.get("verifier_result") or {}).get("rewards") or {}).get("reward") is not None:
        return True
    return trial.get("exception_info") is not None and not broken(trial)


def pending(root: str, sample: int, task: str, arms: list[str]) -> list[str]:
    return [arm for arm in arms if not any(over(t) for t in trials(root, sample, task, arm))]


if __name__ == "__main__":
    verb, args = sys.argv[1], sys.argv[2:]
    if verb == "brake":
        why = brake(args[0], sys.stdin.read(), float(args[1]), float(args[2]), args[3])
        if why:
            print(why)
        sys.exit(1 if why else 0)
    elif verb == "pending":
        print(" ".join(pending(args[0], int(args[1]), args[2], args[3:])))
    else:
        sys.exit(__doc__)
