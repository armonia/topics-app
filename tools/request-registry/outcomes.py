#!/usr/bin/env python3
"""Every request of the user has an outcome: done, rejected, alive or lost.

Lost: no outcome after 48 hours, card archived or gone, card closed without proof.
The check runs every day (`python3 outcomes.py check`) and appends the new lost requests to a note file
(config key paths.lost_requests_note), so whatever reads that file picks them up: no new channel.
A rejection or a manual closing lives in outcomes.jsonl, append-only: {id, outcome, why, premise|proof}.
"""
import datetime as dt
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import linking  # noqa: E402
import registry  # noqa: E402

OUTCOMES = registry.SETTINGS.outcomes
STATE_DIR = registry.SETTINGS.outcomes_state_dir
NOTE = registry.SETTINGS.lost_requests_note
GRACE = dt.timedelta(hours=48)
# Recent lost requests go to the note: the older history stays in the report, or it would drown the rest.
NOTE_WINDOW = dt.timedelta(days=14)
KINDS = {"request", "decision"}
LIVE = {"backlog", "todo", "in_progress", "review"}
PROOF_RE = re.compile(r"\bproof\b|exit 0|\bgreen\b|\bpassed\b", re.I)


def parse_ts(value):
    try:
        return dt.datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None


def has_proof(card):
    """Done with proof: a delivered commit, or a comment that names the proof."""
    if card.get("deliveryCommit") or card.get("landingState") in {"landed", "merged"}:
        return True
    comments = card.get("recentComments") or []
    return any(PROOF_RE.search(str(c.get("content", c) if isinstance(c, dict) else c)) for c in comments)


def classify(voice, cards, overrides, now, sessions=(), commits=()):
    """cards: id -> card (all of them, closed and archived too); a missing card is gone.
    With no written link it looks for one in cards, sessions and commits: a certain link decides, a probable one leaves "review"."""
    manual = overrides.get(voice["id"])
    if manual:
        if manual.get("outcome") == "rejected":
            if manual.get("why") and manual.get("premise"):
                return "rejected", manual["why"]
            return "lost", "rejection without a reason and a premise"
        if manual.get("outcome") == "done":
            if manual.get("proof"):
                return "done", manual["proof"]
            return "lost", "closed by hand without proof"
    link = voice.get("link") or {}
    ref = link.get("ref")
    if ref and not str(ref).startswith("run:"):
        card = next((c for k, c in cards.items() if k == ref or k.startswith(str(ref))), None)
        if card is None:
            return "lost", "card archived or gone"
        if card.get("archived"):
            return "lost", "card archived"
        status = card.get("status")
        if status == "done":
            return ("done", "card closed with proof") if has_proof(card) else ("lost", "card closed without proof")
        if status in LIVE:
            return "alive", "card " + str(status)
    links = linking.find_links(voice, cards, sessions, commits) if not ref else []
    for strength, _score, kind, target in links:
        if strength != "certain":
            continue
        if kind == "session":
            return "done", "session " + target + " carried it out"
        card = cards[target]
        if card.get("status") == "done" and has_proof(card):
            return "done", "card " + target[:8] + " closed with proof"
        if card.get("status") in LIVE and not card.get("archived"):
            return "alive", "card " + target[:8] + " " + str(card.get("status"))
    if links:
        return "review", "link not certain: " + links[0][2] + " " + str(links[0][3])[:12]
    stamp = parse_ts(voice.get("ts"))
    if stamp is not None and now - stamp <= GRACE:
        return "alive", "within 48 hours"
    return "lost", "no card and no outcome after 48 hours"


def evaluate(voices, cards, overrides, now, sessions=(), commits=()):
    out = []
    for voice in voices:
        if voice.get("author") != "user" or voice.get("type") not in KINDS:
            continue
        outcome, reason = classify(voice, cards, overrides, now, sessions, commits)
        out.append({"id": voice["id"], "ts": voice.get("ts"), "text": voice.get("text", ""), "outcome": outcome, "reason": reason})
    return out


def lost_for_note(results, now, already, previous):
    """Recent lost requests not yet reported and already lost in the previous run: one seen only once may be a missed link."""
    fresh = []
    for item in results:
        stamp = parse_ts(item["ts"])
        if item["outcome"] == "lost" and item["id"] not in already and item["id"] in previous and stamp and now - stamp <= NOTE_WINDOW:
            fresh.append(item)
    return fresh


def note_lines(items, now):
    lines = []
    for item in items:
        hours = int((now - parse_ts(item["ts"])).total_seconds() // 3600)
        text = re.sub(r"\s+", " ", item["text"])[:140]
        lines.append("new lost request [%s] %d h ago: %s (%s)" % (item["id"], hours, text, item["reason"]))
    return lines


def read_jsonl(path):
    if not Path(path).exists():
        return []
    with open(path, encoding="utf-8") as handle:
        return [json.loads(line) for line in handle if line.strip()]


def load_overrides():
    return {e["id"]: e for e in read_jsonl(OUTCOMES)}


def load_evidence(voices):
    """Cards (also closed), sessions and commits of the period the registry covers."""
    import evidence
    stamps = [t for t in (parse_ts(v.get("ts")) for v in voices) if t]
    evidence.annotate_own_session(voices)
    since, until = min(stamps) - dt.timedelta(hours=1), max(stamps)
    return evidence.load_cards(since), evidence.sessions_for(voices, since, until), evidence.commits_since(since)


def report_lines(items):
    return "".join("- [%s] %s: %s (%s)\n" % (i["id"], (i["ts"] or "")[:10], re.sub(r"\s+", " ", i["text"])[:160], i["reason"]) for i in items)


def check(now=None, write=True):
    now = now or dt.datetime.now(dt.timezone.utc)
    # The registry is append-only: a voice that got a link later appears twice, the latest row is the true one.
    voices = list(registry.load_registry().values())
    if not voices:
        print(json.dumps({"day": now.strftime("%Y-%m-%d"), "outcomes": {}, "to_note": 0}))
        return []
    cards, sessions, commits = load_evidence(voices)
    results = evaluate(voices, cards, load_overrides(), now, sessions, commits)
    seen_path = STATE_DIR / "reported.json"
    already = set(json.loads(seen_path.read_text())) if seen_path.exists() else set()
    first_round = not seen_path.exists()
    previous_path = STATE_DIR / "lost-previous-run.json"
    previous = set(json.loads(previous_path.read_text())) if previous_path.exists() else set()
    fresh = lost_for_note(results, now, already, previous)
    lost_all = [i for i in results if i["outcome"] == "lost"]
    day = now.strftime("%Y-%m-%d")
    counts = {}
    for item in results:
        counts[item["outcome"]] = counts.get(item["outcome"], 0) + 1
    if write:
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        with open(STATE_DIR / (day + ".jsonl"), "w", encoding="utf-8") as handle:
            for item in results:
                handle.write(json.dumps(item, ensure_ascii=False) + "\n")
        report = STATE_DIR / (day + ".md")
        report.write_text("# Requests with no outcome on " + day + "\n\n" + report_lines(lost_all)
                          + "\n# To review (link not certain)\n\n" + report_lines(i for i in results if i["outcome"] == "review"),
                          encoding="utf-8")
        # The first round would flood the note with the whole history: one summary line, the list stays in the report.
        lines = ["requests with no outcome: %d, the list is in %s" % (len(lost_all), report)] if first_round else note_lines(fresh, now)
        if lines and (fresh or first_round):
            NOTE.parent.mkdir(parents=True, exist_ok=True)
            with open(NOTE, "a", encoding="utf-8") as handle:
                handle.write("\n## " + now.astimezone().strftime("%Y-%m-%d %H:%M") + "\n" + "\n".join(lines) + "\n")
        previous_path.write_text(json.dumps(sorted(i["id"] for i in lost_all)))
        seen_path.write_text(json.dumps(sorted(already | {i["id"] for i in fresh})))
    print(json.dumps({"day": day, "outcomes": counts, "to_note": 1 if first_round else len(fresh)}, ensure_ascii=False))
    return results


if __name__ == "__main__":
    if sys.argv[1:2] == ["check"]:
        check(write="--dry-run" not in sys.argv)
    else:
        print("usage: outcomes.py check [--dry-run]")
        sys.exit(2)
