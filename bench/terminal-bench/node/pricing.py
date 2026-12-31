"""List price of a call, and the points of one account's week it stands for.

points = list price x points per dollar x SAFETY. The rate is the one Topics measures
(/api/usage/quota-rate, pushed by the Mac) and never less than RATE_FLOOR. Rows copied
from native/server-metering/src/money/model_pricing.rs; an unknown model costs like the dearest.
"""
import json
import math
import os

BASE = os.environ.get("TBENCH_BASE") or os.path.dirname(os.path.abspath(__file__))
LEDGER, ACCOUNTS = f"{BASE}/ledger.jsonl", f"{BASE}/accounts.json"
RATE_FLOOR, SAFETY = 0.0266, 1.5
# input, output, cache read as a share of input
ROWS = [("claude-sonnet-5-", (2, 10, .05)), ("claude-sonnet-5", (2, 10, .1)), ("claude-sonnet", (3, 15, .1)),
        ("claude-opus-5-", (4, 20, .05)), ("claude-opus-4-1", (15, 75, .1)), ("claude-opus", (5, 25, .1)),
        ("claude-haiku", (1, 5, .1))]
DEAREST = (15, 75, .1)


def usd(model, t):
    i, o, r = next((p for k, p in ROWS if model.startswith(k)), DEAREST)
    w = t.get("cache_write", 0)
    w1 = min(t.get("cache_write_1h", 0), w)
    return (t.get("input", 0) * i + t.get("output", 0) * o + t.get("cache_read", 0) * i * r
            + (w - w1) * i * 1.25 + w1 * i * 2) / 1e6


def points(model, t):
    try:
        with open(ACCOUNTS) as f:
            rate = float(json.load(f)["pointsPerUsd"])
    except (OSError, ValueError, KeyError, TypeError):
        rate = 0.0
    rate = rate if math.isfinite(rate) else 0.0
    return usd(model, t) * max(rate, RATE_FLOOR) * SAFETY


def read_ledger(round_name=None):
    """Totals; raises on a line that cannot be read. A call left open counts at its estimate."""
    opens, out = {}, {"calls": 0, "points": 0.0, "usd": 0.0, "estimated": 0, "failed": 0, "open": 0,
                      "input": 0, "cache_read": 0, "cache_write": 0, "output": 0}
    if not os.path.exists(LEDGER):
        return out
    with open(LEDGER) as f:
        for raw in f:
            d = json.loads(raw)
            if round_name and d["round"] != round_name:
                continue
            if d["ev"] == "open":
                opens[d["call"]] = float(d["points"])
                continue
            opens.pop(d["call"], None)
            out["calls"] += 1
            out["estimated"] += bool(d["estimated"])
            out["failed"] += d["status"] != 200
            for k in ("points", "usd", "input", "cache_read", "cache_write", "output"):
                out[k] += d.get(k, 0)
    out["open"], out["points"] = len(opens), out["points"] + sum(opens.values())
    return out
