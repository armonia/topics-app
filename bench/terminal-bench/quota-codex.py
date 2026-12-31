#!/usr/bin/env python3
"""Prints {"fiveHour":<pct>,"weekly":<pct>} of the ChatGPT plan Codex runs on.

Read from the newest `rate_limits` the Codex trials themselves recorded under
the jobs folders given as arguments; a window already reset counts zero, and so
does a run with no trial yet. For QUOTA_COMMAND on the Codex arm.
"""
import glob
import json
import os
import sys
import time


def used(window):
    if not window or window.get("resets_at", 0) < time.time():
        return 0.0
    return window["used_percent"]


files = [f for root in sys.argv[1:] for f in glob.glob(f"{root}/codex/**/*.jsonl", recursive=True)]
for path in sorted(files, key=os.path.getmtime, reverse=True):
    for line in reversed(open(path, errors="replace").read().splitlines()):
        if '"rate_limits"' not in line:
            continue
        limits = (json.loads(line).get("payload") or {}).get("rate_limits") or {}
        if limits.get("primary"):
            print(json.dumps({"fiveHour": used(limits["primary"]), "weekly": used(limits.get("secondary"))}))
            sys.exit(0)
print(json.dumps({"fiveHour": 0.0, "weekly": 0.0}))
