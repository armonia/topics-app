#!/usr/bin/env python3
"""Quality bar of the request registry.

Measures the registry with a raw transcript parser that is independent of registry.py, against reference
files you keep outside the repository (config keys bar.admitted_file and bar.sample_file, formats in README.md).
A check whose reference file is not configured is reported as SKIP and does not fail the bar.

  python3 bar.py             run every check on the configured window (default: the last 7 days)
  python3 bar.py --selftest  prove, on synthetic data, that checks 5 and 6 turn red on a mutation

Checks: 1 recall on the admitted items, 2 precision on the labelled sample, 3 sample coverage, 4 mutant
without the secondary source, 5 prefilter cleanliness, 6 sender cleanliness, 7 cards that would be created,
8 unit tests.
"""

import bisect
import datetime as dt
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import unicodedata
from pathlib import Path

import config

HERE = Path(__file__).resolve().parent
SETTINGS = config.load()
BAR_OUT = SETTINGS.bar_out_dir
PROJECTS = SETTINGS.projects_dir
TOPICS_DB = SETTINGS.topics_db
OWNER_IDS = SETTINGS.owner_ids
# Folder-name prefixes of the secondary agent source (empty = the source is off).
SECONDARY_PREFIX = SETTINGS.secondary_dir_prefixes
SECONDARY_MARKER = SETTINGS.secondary_context_marker
PREFILTER_PREFIXES = (
    "<task-notification>", "[system notification", "[inter-session message]", "[cron:",
    "you are shown", "subagent completion", "cli agent (claude-cli)",
    'agent "', "background agent", "ultracode is on", "caveat:",
    "base directory for this skill", "[request interrupted",
) + SETTINGS.extra_prefilter_prefixes
CLAUDE_IGNORED_PREFIXES = (
    "<system-reminder>", "<command-", "<local-command", "this session is being continued",
)
# The desktop app puts <system-reminder> blocks in front of the user's text: the block goes, not the turn.
SYSTEM_REMINDER_BLOCK = re.compile(r"<system-reminder>.*?</system-reminder>", re.S)
RECALL_THRESHOLD = 1.0
PRECISION_THRESHOLD = 0.9
SAMPLE_COVERAGE_THRESHOLD = 0.9
MUTANT_RECALL_CEILING = 0.5
WOULD_CREATE_MAX = 80
TS_TOLERANCE = 3.0
DEFAULT_WINDOW_DAYS = 7
# Discard reasons that make a voice invalid when its source message carries them (check 5).
REASON_UNDER_3 = "under 3 characters"
REASON_PREFILTER = "prefilter: starts with `"
REASON_CLAUDE_FILTER = "claude filter (system-reminder, command, tool_use_id, continuation)"
WINDOW = {"start": None, "end": None}


# ---------------------------------------------------------------- utilities

def normalized(text):
    value = unicodedata.normalize("NFKC", str(text or "")).casefold()
    return " ".join(value.split())


def parse_seconds(value):
    try:
        text = str(value).strip()
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        parsed = dt.datetime.fromisoformat(text)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        return parsed.timestamp()
    except (ValueError, TypeError, OverflowError):
        return None


def read_json(path, fallback=None):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return fallback


def read_reference(path):
    """A reference file named in the config; an empty name or an unreadable file means "not configured"."""
    if not path:
        return None
    value = read_json(Path(path).expanduser(), None)
    return value if isinstance(value, list) else None


def records(path):
    result = []
    try:
        with Path(path).open("r", encoding="utf-8") as handle:
            for line in handle:
                try:
                    value = json.loads(line)
                    if isinstance(value, dict):
                        result.append(value)
                except json.JSONDecodeError:
                    continue
    except OSError:
        pass
    return result


# ------------------------------------------------- raw parser (independent)

def block_text(content):
    """Text of a message: a string, or text blocks joined by newlines."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            str(block.get("text", "")) for block in content
            if isinstance(block, dict) and block.get("type") == "text"
        )
    return ""


def secondary_context(text):
    """Last context block (marker + json fence) of a relayed message, and the text after it."""
    position = text.rfind(SECONDARY_MARKER)
    if position < 0:
        return None, ""
    fence = chr(96) * 3
    match = re.search(fence + r"[a-z]*\n(.*?)\n" + fence, text[position:], flags=re.S)
    if not match:
        return None, ""
    try:
        context = json.loads(match.group(1))
    except json.JSONDecodeError:
        return None, ""
    if not isinstance(context, dict):
        return None, ""
    return context, text[position + match.end():]


def secondary_true_text(tail):
    """What the user really wrote: drops blocks introduced by the context marker (history, metadata, quoted
    reply), the Delivery:/System: lines and the history without a fence."""
    kept = []
    skipping = False
    for line in tail.splitlines():
        stripped = line.strip()
        folded = stripped.casefold()
        if SECONDARY_MARKER in line or folded.startswith(("recent chat history", "chat history since last reply")):
            skipping = True  # the block lasts until the first empty line
            continue
        if skipping:
            if stripped == "":
                skipping = False
            continue
        if re.match(r"^(System|Delivery):", stripped, flags=re.I):
            continue
        kept.append(line)
    return "\n".join(kept).strip()


def window_bounds():
    if WINDOW["start"] is None:
        now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        start = SETTINGS.bar_window_start
        end = SETTINGS.bar_window_end
        WINDOW["start"] = parse_window_value(start) if start else now - dt.timedelta(days=DEFAULT_WINDOW_DAYS)
        WINDOW["end"] = parse_window_value(end) if end else now
    return WINDOW["start"], WINDOW["end"]


def parse_window_value(value):
    return dt.datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(dt.timezone.utc)


def iso_z(value):
    return value.isoformat(timespec="seconds").replace("+00:00", "Z")


def list_project_files():
    """Every top-level jsonl in the project folders; a folder that disappears breaks nothing."""
    found = []
    try:
        names = sorted(os.listdir(PROJECTS))
    except OSError:
        return found
    for name in names:
        folder = PROJECTS / name
        try:
            entries = os.listdir(folder)
        except OSError:
            continue
        for entry in entries:
            if entry.endswith(".jsonl"):
                found.append(folder / entry)
    return sorted(found)


def prefilter_reason(text):
    cleaned = str(text or "").strip()
    if len(cleaned) < 3:
        return REASON_UNDER_3
    folded = cleaned.casefold()
    for prefix in PREFILTER_PREFIXES:
        if folded.startswith(prefix):
            return REASON_PREFILTER + prefix + "`"
    return None


def raw_messages():
    """All raw messages of the window, each with the verdict of the collection rules.

    Returns dicts with: source, file, line, ts, msg_id, sender, channel, text, discard (None when collected).
    The file mtime is only a lower bound; messages are filtered by timestamp.
    """
    start, end = window_bounds()
    out = []
    for path in list_project_files():
        try:
            modified = dt.datetime.fromtimestamp(path.stat().st_mtime, tz=dt.timezone.utc)
        except OSError:
            continue
        if modified < start:
            continue
        is_secondary = path.parent.name.startswith(SECONDARY_PREFIX)
        try:
            handle = path.open("r", encoding="utf-8", errors="replace")
        except OSError:
            continue
        with handle:
            for line_number, line in enumerate(handle, 1):
                if '"type":"user"' not in line and '"type": "user"' not in line:
                    continue
                try:
                    record = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(record, dict) or record.get("type") != "user":
                    continue
                if record.get("isMeta") or record.get("isSidechain"):
                    continue
                stamp = parse_seconds(record.get("timestamp"))
                if stamp is None:
                    continue
                when = dt.datetime.fromtimestamp(stamp, tz=dt.timezone.utc)
                if not (start <= when <= end):
                    continue
                text = block_text((record.get("message") or {}).get("content"))
                # Only turns written by a person (origin.kind or turnOrigin "human") lose the block: the agent
                # turns behind it stay out.
                origin = record.get("origin")
                origin = (origin.get("kind") if isinstance(origin, dict) else None) or record.get("turnOrigin")
                if not is_secondary and origin == "human":
                    text = SYSTEM_REMINDER_BLOCK.sub("", text)
                text = text.strip()
                if not text:
                    continue
                item = {
                    "file": path.parent.name + "/" + path.name, "line": line_number,
                    "ts": record.get("timestamp"), "epoch": stamp,
                    "discard": None, "sender": "", "channel": "claude",
                }
                if not is_secondary:
                    item.update(source="claude", msg_id=str(record.get("uuid") or ""), text=text)
                    low = text.casefold()
                    if low.startswith(CLAUDE_IGNORED_PREFIXES) or "tool_use_id" in text:
                        item["discard"] = REASON_CLAUDE_FILTER
                else:
                    context, tail = secondary_context(text)
                    item.update(source="secondary", msg_id=str(record.get("uuid") or ""), text=text)
                    if context is None:
                        item["discard"] = "secondary message without context block"
                    else:
                        sender = context.get("sender") or {}
                        sender_id = str(sender.get("id", "")) if isinstance(sender, dict) else ""
                        item["sender"] = sender_id
                        item["msg_id"] = str(context.get("message_id") or "")
                        item["channel"] = "phone" if sender_id.startswith("+") else "chat"
                        if OWNER_IDS and sender_id not in OWNER_IDS:
                            item["discard"] = "secondary sender is not an owner (" + str(sender.get("name", sender_id)) + ")"
                        elif not item["msg_id"]:
                            item["discard"] = "secondary message without message_id"
                        else:
                            item["text"] = secondary_true_text(tail)
                            if not item["text"]:
                                item["discard"] = "secondary message with empty body"
                if item["discard"] is None:
                    why = prefilter_reason(item["text"])
                    if why:
                        item["discard"] = why
                out.append(item)
    out.extend(topics_messages(start, end))
    out.sort(key=lambda m: (m["epoch"], m["source"], m["msg_id"]))
    # A secondary message_id arrives more than once: the first (oldest) counts.
    seen = set()
    for item in out:
        if item["source"] == "secondary" and item["discard"] is None:
            if item["msg_id"] in seen:
                item["discard"] = "duplicate of the same secondary message_id"
            seen.add(item["msg_id"])
    return out


def topics_messages(start, end):
    result = []
    if not TOPICS_DB.exists():
        return result
    uri = "file:" + str(TOPICS_DB).replace("?", "%3F") + "?mode=ro"
    try:
        connection = sqlite3.connect(uri, uri=True, timeout=5)
        rows = connection.execute(
            "SELECT id, session_key, timestamp, content FROM messages WHERE role='user' AND timestamp >= ? AND timestamp <= ?",
            (iso_z(start), iso_z(end)),
        ).fetchall()
        connection.close()
    except sqlite3.Error:
        return result
    for row_id, session, stamp_text, content in rows:
        stamp = parse_seconds(stamp_text)
        if stamp is None or not isinstance(content, str) or not content.strip():
            continue
        item = {
            "file": "topics.db:" + str(session), "line": 0, "ts": stamp_text, "epoch": stamp,
            "discard": None, "sender": "", "channel": "topics", "source": "topics",
            "msg_id": str(row_id), "text": content.strip(),
        }
        why = prefilter_reason(item["text"])
        if why:
            item["discard"] = why
        result.append(item)
    return result


# ------------------------------------------------------------------ coverage

class Coverage:
    """Index of the voices to answer: is this source covered?"""

    def __init__(self, voices):
        self.times = []
        self.ids = set()
        self.quotes = []
        for voice in voices:
            self.quotes.append(normalized(voice.get("quote", "")))
            for src in voice.get("src") or []:
                if not isinstance(src, dict):
                    continue
                self.ids.add(str(src.get("msg_id", "")))
                stamp = parse_seconds(src.get("ts"))
                if stamp is not None:
                    self.times.append(stamp)
        self.times.sort()

    def near(self, stamp):
        if stamp is None:
            return False
        position = bisect.bisect_left(self.times, stamp - TS_TOLERANCE)
        return position < len(self.times) and abs(self.times[position] - stamp) <= TS_TOLERANCE

    def covers(self, entry):
        sources = [entry.get("source_message")] + list(entry.get("alternative_messages") or [])
        for source in sources:
            if not source:
                continue
            if source.get("msg_id") and str(source["msg_id"]) in self.ids:
                return True
            if self.near(parse_seconds(source.get("ts"))):
                return True
        quotes = [q for q in entry.get("quotes", []) if q]
        return any(quote in citation for quote in quotes for citation in self.quotes)


# ------------------------------------------------- cleanliness re-read from raw

class RawIndex:
    def __init__(self, raw):
        self.by_id = {}
        self.by_time = []
        for item in raw:
            self.by_id.setdefault(item["msg_id"], []).append(item)
            self.by_time.append(item)

    def resolve(self, src, source):
        found = [m for m in self.by_id.get(str(src.get("msg_id", "")), []) if not source or m["source"] == source]
        if found:
            return found
        stamp = parse_seconds(src.get("ts"))
        if stamp is None:
            return []
        return [m for m in self.by_time if abs(m["epoch"] - stamp) < 0.5 and (not source or m["source"] == source)]


def check_prefilter(voices, index):
    """Voices whose source message, re-read from raw, the prefilter would have discarded."""
    violations = []
    for voice in voices:
        for src in voice.get("src") or []:
            if not isinstance(src, dict):
                continue
            messages = index.resolve(src, voice.get("source"))
            if not messages:
                violations.append((voice.get("id"), "src not found in the raw data: " + str(src)))
                continue
            for message in messages:
                reason = message["discard"]
                if reason and (reason.startswith(REASON_PREFILTER) or reason.startswith(REASON_UNDER_3) or reason.startswith("claude filter")):
                    violations.append((voice.get("id"), reason + " | " + " ".join(message["text"].split())[:50]))
                    break
    return violations


def check_senders(voices, index, owner_ids=None):
    """Secondary voices: the sender id re-read from the raw context block must be an owner id.
    With no owner ids configured there is nothing to check against, only the source must exist."""
    owners = OWNER_IDS if owner_ids is None else owner_ids
    violations = []
    for voice in voices:
        sources = [s for s in voice.get("src") or [] if isinstance(s, dict)]
        seen_secondary = False
        for src in sources:
            # A src is compared with secondary records by msg_id ONLY: the message id is the identity of a
            # message, the time is not (a claude voice must never attach to a foreign secondary record of the same second).
            matches = [m for m in index.by_id.get(str(src.get("msg_id", "")), []) if m["source"] == "secondary"]
            for message in matches:
                seen_secondary = True
                if owners and message["sender"] not in owners:
                    violations.append((voice.get("id"), "secondary sender " + repr(message["sender"]) + " | " + str(message["discard"])))
        if voice.get("source") == "secondary" and not seen_secondary:
            violations.append((voice.get("id"), "secondary voice without a secondary source in the raw data"))
    return violations


# --------------------------------------------------------------------- runs

def run_replay(output_dir, exclude_source=None):
    start, end = window_bounds()
    command = [
        "taskpolicy", "-b", sys.executable, str(HERE / "registry.py"), "replay",
        "--from", iso_z(start), "--to", iso_z(end), "--no-board", "--out", str(output_dir),
    ]
    if exclude_source:
        command.extend(["--exclude-source", exclude_source])
    try:
        result = subprocess.run(command, capture_output=True, text=True, check=False)
    except OSError as error:
        return 127, "", str(error)
    return result.returncode, result.stdout, result.stderr


STATE = {"failed": False}


def report(label, actual, relation, threshold, passed):
    STATE["failed"] |= not passed
    print(f"{label}: {actual} {relation} {threshold} [{'PASS' if passed else 'FAIL'}]")


def skip(label, why):
    print(f"{label}: [SKIP] {why}")


def is_secondary_entry(entry):
    source = entry.get("source_message") or {}
    return any(p in str(source.get("file", "")) for p in SECONDARY_PREFIX)


def main():
    admitted_all = read_reference(SETTINGS.bar_admitted_file)
    sample = read_reference(SETTINGS.bar_sample_file)
    admitted = [e for e in admitted_all or [] if e.get("admitted")]
    root = BAR_OUT
    root.mkdir(parents=True, exist_ok=True)
    full_out, mutant_out = root / "full", root / "mutant"
    full_code, _, full_err = run_replay(full_out)
    mutant_code = None
    if SECONDARY_PREFIX and admitted:
        mutant_code, _, mutant_err = run_replay(mutant_out, "secondary")
        if mutant_code != 0:
            print("replay without the secondary source: exit " + str(mutant_code) + " | " + mutant_err.strip()[-300:])
    if full_code != 0:
        print("full replay: exit " + str(full_code) + " | " + full_err.strip()[-300:])
    voices = records(full_out / "voices.jsonl") if full_code == 0 else []
    mutant_voices = records(mutant_out / "voices.jsonl") if mutant_code == 0 else []
    would_create = records(full_out / "would_create.jsonl") if full_code == 0 else []

    # 1. recall on the admitted items
    if admitted:
        coverage = Coverage(voices)
        missed = [e for e in admitted if not coverage.covers(e)]
        recall = (len(admitted) - len(missed)) / len(admitted)
        report("1 recall on admitted", f"{len(admitted) - len(missed)}/{len(admitted)} ({recall:.3f})", ">=", RECALL_THRESHOLD,
               full_code == 0 and recall >= RECALL_THRESHOLD)
        for entry in missed:
            print("   missed: " + str(entry.get("set")) + " " + str(entry.get("id")) + " | " + str(entry.get("reason", ""))[:100])
    else:
        skip("1 recall on admitted", "no bar.admitted_file configured")

    # 2-3. precision and coverage of the sample
    if sample:
        by_message = {}
        for voice in voices:
            for src in voice.get("src") or []:
                if isinstance(src, dict):
                    by_message.setdefault(str(src.get("msg_id", "")), []).append(voice)
        produced, good, false_positive = 0, 0, []
        must, must_covered = 0, 0
        for entry in sample:
            ids = [entry["msg_id"]] + [x["msg_id"] for x in entry.get("other_references", [])]
            found = {id(v): v for i in ids for v in by_message.get(i, [])}.values()
            expected = {v["author"] for v in entry.get("expected_voices", [])}
            if found:
                produced += 1
                if entry.get("must_have_voices") and all(v.get("author") in expected for v in found):
                    good += 1
                else:
                    false_positive.append((entry, list(found)))
            if entry.get("must_have_voices"):
                must += 1
                must_covered += 1 if found else 0
        precision = good / produced if produced else 0.0
        report("2 sample precision", f"{good}/{produced} ({precision:.3f})", ">=", PRECISION_THRESHOLD,
               full_code == 0 and produced > 0 and precision >= PRECISION_THRESHOLD)
        for entry, found in false_positive:
            why = "must give zero voices" if not entry.get("must_have_voices") else "author differs from the expected one"
            print("   false positive (" + why + "): " + entry["msg_id"] + " \"" + " ".join(str(entry.get("truncated_text", "")).split())[:60] + "\" -> "
                  + "; ".join(str(v.get("author")) + "/" + str(v.get("type")) + ": " + str(v.get("text"))[:50] for v in found[:2]))
        sample_cov = must_covered / must if must else 0.0
        report("3 sample coverage", f"{must_covered}/{must} ({sample_cov:.3f})", ">=", SAMPLE_COVERAGE_THRESHOLD,
               full_code == 0 and sample_cov >= SAMPLE_COVERAGE_THRESHOLD)
    else:
        skip("2 sample precision", "no bar.sample_file configured")
        skip("3 sample coverage", "no bar.sample_file configured")

    # 4. mutant: without the secondary source the recall on the secondary admitted items collapses
    secondary_entries = [e for e in admitted if is_secondary_entry(e)]
    if secondary_entries and mutant_code is not None:
        mutant_coverage = Coverage(mutant_voices)
        mutant_hits = sum(1 for e in secondary_entries if mutant_coverage.covers(e))
        mutant_recall = mutant_hits / len(secondary_entries)
        report("4 mutant without secondary", f"{mutant_hits}/{len(secondary_entries)} ({mutant_recall:.3f})", "<", MUTANT_RECALL_CEILING,
               mutant_code == 0 and full_code == 0 and mutant_recall < MUTANT_RECALL_CEILING)
    else:
        skip("4 mutant without secondary", "no secondary source or no admitted secondary items")

    # 5-6. cleanliness re-read from raw
    index = RawIndex(raw_messages())
    prefilter_violations = check_prefilter(voices, index)
    report("5 prefilter cleanliness", len(prefilter_violations), "=", 0, full_code == 0 and not prefilter_violations)
    for voice_id, why in prefilter_violations[:10]:
        print("   voice " + str(voice_id) + ": " + why)
    sender_violations = check_senders(voices, index)
    report("6 secondary sender cleanliness", len(sender_violations), "=", 0, full_code == 0 and not sender_violations)
    for voice_id, why in sender_violations[:10]:
        print("   voice " + str(voice_id) + ": " + why)

    # 7. cards that would be created
    report("7 would_create", len(would_create), "<=", WOULD_CREATE_MAX, full_code == 0 and len(would_create) <= WOULD_CREATE_MAX)

    # 8. unit tests of the repo
    tests = subprocess.run([sys.executable, "-m", "unittest", "discover", "-s", "tests"], cwd=HERE,
                           capture_output=True, text=True, check=False)
    report("8 unittest", "exit " + str(tests.returncode), "=", "exit 0", tests.returncode == 0)
    if tests.returncode != 0:
        print("   " + (tests.stderr.strip().splitlines() or ["(no output)"])[-1][:200])
    return 1 if STATE["failed"] else 0


# ------------------------------------------------------------------ selftest

def synthetic_raw():
    """Four fabricated raw messages: a clean one and a prefiltered one from claude, a clean one and a foreign-sender one from the secondary source."""
    def item(source, msg_id, text, discard=None, sender=""):
        return {"source": source, "msg_id": msg_id, "ts": "2030-01-01T10:00:00Z", "epoch": 1893492000.0, "text": text,
                "discard": discard, "sender": sender, "channel": source, "file": source + "/s.jsonl", "line": 1}
    return [
        item("claude", "c-good", "please add a dark theme to the settings page"),
        item("claude", "c-bad", "<task-notification> job finished", REASON_PREFILTER + "<task-notification>`"),
        item("secondary", "s-good", "send the weekly report on friday", sender="user-1"),
        item("secondary", "s-bad", "buy the tickets", "secondary sender is not an owner (Bob)", sender="user-2"),
    ]


def selftest():
    """Checks 5 and 6 must turn red on a mutation, without using registry.py."""
    owners = {"user-1"}
    index = RawIndex(synthetic_raw())

    def make_voice(number, source, msg_id):
        return {
            "id": "selftest%02d" % number, "source": source, "channel": source, "author": "user",
            "type": "request", "text": "test voice", "quote": "harmless test text",
            "src": [{"ts": "2030-01-01T10:00:00Z", "msg_id": msg_id}],
        }

    clean = [make_voice(0, "claude", "c-good"), make_voice(1, "secondary", "s-good")]
    mutated = clean + [make_voice(90, "claude", "c-bad"), make_voice(91, "secondary", "s-bad")]
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "voices.jsonl"
        path.write_text("".join(json.dumps(v, ensure_ascii=False) + "\n" for v in mutated), encoding="utf-8")
        mutated_voices = records(path)
    clean_prefilter, clean_senders = check_prefilter(clean, index), check_senders(clean, index, owners)
    mutated_prefilter, mutated_senders = check_prefilter(mutated_voices, index), check_senders(mutated_voices, index, owners)
    print("valid file: prefilter %d violations, senders %d violations (expected 0, 0)" % (len(clean_prefilter), len(clean_senders)))
    print("file with mutation: prefilter %d violations (expected >=1), senders %d violations (expected >=1)"
          % (len(mutated_prefilter), len(mutated_senders)))
    detected = (
        not clean_prefilter and not clean_senders
        and any(v[0] == "selftest90" for v in mutated_prefilter)
        and any(v[0] == "selftest91" for v in mutated_senders)
    )
    print("selftest: " + ("mutation detected, 5 and 6 cannot pass by construction" if detected else "FAILED"))
    return 0 if detected else 1


if __name__ == "__main__":
    if "--selftest" in sys.argv[1:]:
        sys.exit(selftest())
    sys.exit(main())
