#!/usr/bin/env python3
"""QUOTA_COMMAND of a round on the node: {"fiveHour": pct, "weekly": points}.

`weekly` is what the rounds themselves have spent (ledger of meter.py), so the brake of
round_rules.py counts only that. Whether an account of the plan still has room is decided
here: when none has, or anything cannot be read, nothing is printed and the round stops.
last-check.json says why, and whether waiting can help.
"""
import http.client
import json
import os
import shutil
import socket
import sys
import time

from pricing import ACCOUNTS, BASE, read_ledger

WEEK_MAX, FIVE_MAX = 0.90, 0.80
PUSH_AGE, READ_AGE = 300, 1800
DISK_GB = 13  # under 12 the node's disk guard empties the shared build caches
TOTAL = float(os.environ.get("TOTAL_POINTS_MAX", "10"))


def end(ok, why, out=None, final=False):
    with open(f"{BASE}/last-check.json.tmp", "w") as f:
        json.dump({"at": time.strftime("%FT%TZ", time.gmtime()), "ok": ok, "why": why, "final": final}, f)
    os.replace(f"{BASE}/last-check.json.tmp", f"{BASE}/last-check.json")
    print(json.dumps(out)) if ok else print(why, file=sys.stderr)
    sys.exit(0 if ok else 1)


class Hub(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(10)
        self.sock.connect(f"{BASE}/sock/hub/hub.sock")


def main():
    spent = read_ledger()["points"]
    if spent >= TOTAL:
        end(False, f"both rounds together used {spent:.2f} points, limit {TOTAL:g}", final=True)
    with open(ACCOUNTS) as f:
        d = json.load(f)
    now = time.time()
    if abs(now - d["pushedAt"]) > PUSH_AGE:
        end(False, f"readings pushed {now - d['pushedAt']:.0f} s ago")
    fresh = [a for a in d["accounts"] if a["available"] is True and now - a["updatedAt"] / 1000 < READ_AGE]
    room = [a for a in fresh if 0 <= a["utilization7d"] < WEEK_MAX and 0 <= a["utilization5h"] < FIVE_MAX]
    if not room:
        end(False, f"no account with room (of {len(fresh)} read in the last 30 minutes)")
    free = shutil.disk_usage("/").free / 1e9
    if free < DISK_GB:
        end(False, f"disk: {free:.0f} GB free, {DISK_GB} needed")
    hub = Hub("hub", timeout=10)
    hub.request("GET", "/")
    if hub.getresponse().status != 404:
        end(False, "the model tunnel answers something else")
    five = min(a["utilization5h"] for a in room) * 100
    end(True, f"{len(room)} account(s) with room", {"fiveHour": round(five, 1), "weekly": round(spent, 4)})


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # unreadable: never let through
        end(False, f"unreadable: {type(e).__name__}: {e}")
