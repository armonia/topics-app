"""One round of run-round.sh as numbers per arm, each with the trials it stands on.

Usage: aggregate.py <round dir> <out json> --arms A... [--samples N] [--model M] [--effort E] [--dataset D]

The arms are compared on the cells (task and sample) every arm has finished; the
others are counted in `left_out`. Per arm: quality (passed out of tried), tokens
as Harbor's AgentContext holds them (n_input_tokens = input + cache read + cache
write, n_cache_tokens = cache read, n_output_tokens), the share of the input read
from the cache, and the seconds the agent worked (container and check left out).
A trial with no token count is left out of the token numbers, not counted as
zero: that is why every number carries its own `n`.
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
import statistics

from round_rules import broken, over, trials


def seconds(span: dict | None) -> float | None:
    try:
        start, end = (datetime.datetime.fromisoformat(span[k].replace("Z", "+00:00")) for k in ("started_at", "finished_at"))
        return round((end - start).total_seconds(), 1)
    except (TypeError, KeyError, AttributeError):
        return None


def row(trial: dict) -> dict:
    agent = trial.get("agent_result") or {}
    meta = agent.get("metadata") or {}
    exc = (trial.get("exception_info") or {}).get("exception_type")
    # Failures that are not the model's answer. The trial still counts as failed.
    infra = []
    if broken(trial):
        infra.append(f"exception:{exc}")
    if meta.get("turnEnd") == "error":
        infra.append(f"topics-turn-error:{meta.get('turnCause')}")
    if meta.get("error"):
        infra.append("topics-driver-error" if "arm" in meta else "agent-error")
    log = os.path.join(os.path.dirname(trial.get("path") or ""), "agent", "claude-code.txt")
    if os.path.exists(log):
        with open(log, errors="replace") as f:
            retries = sum('"subtype":"api_retry"' in line for line in f)
        if retries:
            infra.append(f"claude-code-api-retries:{retries}")
    reward = ((trial.get("verifier_result") or {}).get("rewards") or {}).get("reward")
    measured = agent.get("n_input_tokens") is not None and agent.get("n_output_tokens") is not None
    return {
        "passed": reward == 1,
        "input_tokens": agent["n_input_tokens"] if measured else None,
        "cache_read_tokens": (agent.get("n_cache_tokens") or 0) if measured else None,
        "output_tokens": agent["n_output_tokens"] if measured else None,
        "seconds": seconds(trial.get("agent_execution")),
        "exception": exc,
        "infra": infra,
        "turn_end": meta.get("turnEnd"),
        # What the server spent beside the session, already out of the tokens above.
        "side_tokens": meta.get("sideTokens"),
        # Only a card: whether it was delivered, and how many files came back from its worktree.
        **({k: meta.get(k) for k in ("delivered", "carried", "nestedRepos", "queueSeconds")} if meta.get("arm") == "card" else {}),
    }


def summary(rows: list[dict]) -> dict:
    def number(value, n):
        return {"value": value if n else None, "n": n}

    tokens = [r for r in rows if r["input_tokens"] is not None]
    side = [r["side_tokens"] for r in rows if r["side_tokens"] is not None]
    times = [r["seconds"] for r in rows if r["seconds"] is not None]
    total = {k: sum(r[k] for r in tokens) for k in ("input_tokens", "cache_read_tokens", "output_tokens")}
    return {
        "passed": number(sum(r["passed"] for r in rows), len(rows)),
        "pass_rate": number(round(sum(r["passed"] for r in rows) / len(rows), 4) if rows else None, len(rows)),
        **{k: number(v, len(tokens)) for k, v in total.items()},
        "side_tokens": number(sum(side), len(side)),
        "cache_read_share": number(round(total["cache_read_tokens"] / total["input_tokens"], 4) if total["input_tokens"] else None, len(tokens)),
        "seconds_median": number(round(statistics.median(times), 1) if times else None, len(times)),
        "seconds_mean": number(round(statistics.mean(times), 1) if times else None, len(times)),
        "infra": number(sum(bool(r["infra"]) for r in rows), len(rows)),
    }


def aggregate(root: str, arms: list[str], samples: int) -> dict:
    with open(os.path.join(root, "tasks.txt")) as f:
        tasks = f.read().split()
    cells: dict[tuple[str, int], dict[str, dict]] = {}
    for task in tasks:
        for sample in range(1, samples + 1):
            done = {arm: [t for t in trials(root, sample, task, arm) if over(t)] for arm in arms}
            cells[task, sample] = {arm: row(found[-1]) for arm, found in done.items() if found}
    shared = {cell: found for cell, found in cells.items() if len(found) == len(arms)}
    quota = None
    path = os.path.join(root, "quota-round.json")
    if os.path.exists(path):
        with open(path) as f:
            quota = json.load(f)
    return {
        "schema": "bench-terminal-bench-round-v1",
        "tasks": tasks, "samples": samples,
        "cells_planned": len(cells), "cells_compared": len(shared),
        "left_out": sorted(f"{task} s{sample}: {', '.join(a for a in arms if a not in found)}"
                           for (task, sample), found in cells.items() if len(found) < len(arms)),
        # From the first reading to the last one BEFORE a group: the last group is not in it.
        "weekly_quota_points": quota["spent"] if quota else None,
        "arms": {arm: summary([found[arm] for found in shared.values()]) for arm in arms},
        "trials": [{"task": task, "sample": sample, "arm": arm, **r}
                   for (task, sample), found in cells.items() for arm, r in found.items()],
    }


def table(result: dict) -> str:
    """Every number is followed by the trials behind it, in brackets."""
    def cell(number, show):
        return "-" if number["value"] is None else f"{show(number['value'])} ({number['n']})"

    lines = [f"{result['cells_compared']} of {result['cells_planned']} task samples finished on every arm; in brackets, the trials behind each number", "",
             "| arm | passed | input tokens | output tokens | read from cache | median time | infra |",
             "| --- | --- | --- | --- | --- | --- | --- |"]
    for arm, s in result["arms"].items():
        lines.append("| " + " | ".join([
            arm, f"{s['passed']['value'] or 0} of {s['passed']['n']}", cell(s["input_tokens"], "{:,}".format),
            cell(s["output_tokens"], "{:,}".format), cell(s["cache_read_share"], "{:.1%}".format),
            cell(s["seconds_median"], "{:.0f} s".format), cell(s["infra"], str)]) + " |")
    return "\n".join(lines)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("root")
    ap.add_argument("out")
    ap.add_argument("--arms", nargs="+", required=True)
    ap.add_argument("--samples", type=int, default=1)
    for name in ("model", "effort", "dataset"):
        ap.add_argument(f"--{name}")
    a = ap.parse_args()
    result = aggregate(a.root, a.arms, a.samples)
    result = {"schema": result.pop("schema"), "measured_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
              "model": a.model, "effort": a.effort, "dataset": a.dataset, **result,
              "regenerate": "bash bench/terminal-bench/run-round.sh  (env in bench/terminal-bench/README.md)"}
    with open(a.out, "w") as f:
        json.dump(result, f, indent=2)
    print(table(result))
    print(f"\nwritten {a.out}")
