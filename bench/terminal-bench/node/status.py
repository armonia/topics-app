"""What a round on the node has done and spent. Usage: status.py <round>"""
import os
import subprocess
import sys

from pricing import BASE, read_ledger

sys.path.insert(0, f"{BASE}/repo/bench/terminal-bench")
from round_rules import over, trials  # noqa: E402

name = sys.argv[1]
jobs = f"/root/bench/jobs/{name}"


def text(path):
    if not os.path.exists(path):
        return None
    with open(path) as f:
        return f.read().strip()


state = subprocess.run(["systemctl", "is-active", f"tbench-round@{name}"], capture_output=True, text=True).stdout.strip()
print(f"node unit: {state} · ended: {text(f'{jobs}/ENDED') or 'no'}")
print("last check:", text(f"{BASE}/last-check.json"))
tasks = (text(f"{jobs}/tasks.txt") or "").split()
arms = ("topics-chat", "topics-card", "topics-channel", "claude-code")
done = {a: [t for task in tasks for t in trials(jobs, 1, task, a) if over(t)] for a in arms}
print(f"trials done: {sum(map(len, done.values()))} of {len(tasks) * len(arms)}")
for a, ts in done.items():
    won = sum(((t.get("verifier_result") or {}).get("rewards") or {}).get("reward") == 1 for t in ts)
    print(f"  {a}: {won} passed of {len(ts)}")
for label, only in (("this round", name), ("all rounds", None)):
    s = read_ledger(only)
    print(f"{label}: {s['points']:.3f} points (${s['usd']:.2f} at list price), {s['calls']} calls, "
          f"{s['estimated']} estimated, {s['failed']} refused, {s['open']} open")
print("files:", f"{BASE}/{name}.log", f"{jobs}/result.json")
