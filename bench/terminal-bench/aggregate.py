"""Merge Harbor job results of the two arms into bench/results/terminal-bench-pilot-*.json."""
import glob, json, sys, datetime

jobs, out, model, effort = sys.argv[1:5]
arms = {}
for arm in ("topics", "claude-code"):
    rows = {}
    for f in glob.glob(f"{jobs}/{arm}/**/result.json", recursive=True):
        r = json.load(open(f))
        if "task_name" not in r:
            continue
        rows[r["task_name"]] = {
            "passed": (r.get("verifier_result") or {}).get("rewards", {}).get("reward", 0) == 1,
            "input_tokens": (r.get("agent_result") or {}).get("n_input_tokens") or 0,
            "output_tokens": (r.get("agent_result") or {}).get("n_output_tokens") or 0,
        }
    arms[arm] = rows
common = sorted(set(arms["topics"]) & set(arms["claude-code"]))
def summary(rows):
    n = len(common) or 1
    return {"pass_rate": sum(rows[t]["passed"] for t in common) / n,
            "input_tokens": sum(rows[t]["input_tokens"] for t in common),
            "output_tokens": sum(rows[t]["output_tokens"] for t in common)}
json.dump({"schema": "bench-terminal-bench-pilot-v1",
           "measured_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
           "dataset": "terminal-bench@4.1.0", "model": model, "effort": effort,
           "tasks": common, "n_tasks": len(common),
           "topics": {**summary(arms["topics"]), "per_task": arms["topics"]},
           "claude_code": {**summary(arms["claude-code"]), "per_task": arms["claude-code"]},
           "regenerate": "bash bench/terminal-bench/run-pilot.sh"}, open(out, "w"), indent=2)
