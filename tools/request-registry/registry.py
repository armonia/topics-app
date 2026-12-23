#!/usr/bin/env python3
"""Collects requests, decisions and rules from Claude Code, a secondary agent source and Topics.

Reads the transcripts of Claude Code sessions (and, when configured, a second agent runtime plus the
Topics database), asks an LLM to extract what the person asked for, appends it to an append-only
registry and, when a board is configured, turns what nobody is working on into a card.
Everything that varies between users lives in config.py."""

import argparse
import collections
import datetime as dt
import email.utils
import errno
import hashlib
import http.client
import json
import os
import re
import socket
import sqlite3
import ssl
import subprocess
import sys
import time
import unicodedata
import urllib.error
import urllib.request
from pathlib import Path

import config

SETTINGS = config.load()
PROJECTS = SETTINGS.projects_dir
TOPICS_DB = SETTINGS.topics_db
# Moving these paths is how tests and dry runs avoid touching the live registry.
REGISTRY = SETTINGS.registry
STATE = SETTINGS.state
RUN_STATS = STATE.parent / "stats.json"
CACHE = SETTINGS.cache
RULES_FILE = SETTINGS.rules_file
# Cards go to one board (project id in the config). Empty = no board: voices are registered and stay pending.
REQUEST_BOARD = SETTINGS.board_project_id
PROVIDERS = SETTINGS.providers
GEMINI_URL = PROVIDERS["gemini"]["url"]
GROQ_URL = PROVIDERS["groq"]["url"]
GEMINI_MODEL = PROVIDERS["gemini"]["model"]
GROQ_MODEL = PROVIDERS["groq"]["model"]
PROVIDER_ORDER = SETTINGS.provider_order
PROMPT_VERSION = "request-extraction-v1"
# Sender ids that count as the user in the secondary source. Empty = every sender is accepted.
OWNER_IDS = SETTINGS.owner_ids
# Folder-name prefixes (inside PROJECTS) of the secondary agent source. Empty = the source is off.
SECONDARY_PREFIXES = SETTINGS.secondary_dir_prefixes
RETRY_LIMIT = 3  # 6 attempts x (60 s wait + 20 s pause) on a slow provider cost 8 minutes per batch and killed a nightly run at 2400 s
RATE_LIMIT_RETRIES = 6  # providers limit tokens per minute: several 65 s waits are normal on a busy night
INGEST_DEADLINE_S = 1800  # past this ingest stops cleanly: what is already extracted is in the registry, the next run takes the rest
PROVIDER_TIMEOUT_S = 60
KEYCHAIN_TIMEOUT_S = 8
KEYCHAIN_ITEM_NOT_FOUND = 44  # The shell exit status for macOS errSecItemNotFound (-25300).
INGEST_SLICE = 20  # messages per slice: each slice is written to the registry before the next, so a run stopped by time loses nothing
BATCH_TOKEN_BUDGET = 5000
MAX_BATCH_MESSAGES = 4
SIMILARITY_THRESHOLD = 0.30
# A request that follows another one in the same conversation within this gap joins its card.
THREAD_GAP = dt.timedelta(hours=2)
PREVIOUS_TURN_LIMIT = 300
# Prompts that Topics itself sends to a model, never typed by a person.
MACHINE_PROMPT_PREFIXES = ("Da questa richiesta ricava un TITOLO",)  # allow-italian: exact text of the prompt Topics sends (server/services/task-title.ts)
# The desktop app puts <system-reminder> blocks in front of what the person typed: the block goes, the turn stays.
# Dropping the whole turn lost one desktop message out of four.
SYSTEM_REMINDER_BLOCK = re.compile(r"<system-reminder>.*?</system-reminder>", re.S)
PRIORITY = {"claude": 1, "topics": 2, "secondary": 3}
PREFILTER_PREFIXES = (
    "<task-notification>", "[system notification", "[inter-session message]", "[cron:",
    "you are shown", "subagent completion", "cli agent (claude-cli)",
    'agent "', "background agent", "ultracode is on", "caveat:",
    "base directory for this skill", "[request interrupted",
) + SETTINGS.extra_prefilter_prefixes
STOPWORDS = set("""
a about after again all also am an and any are as at be because been before being both but by can could did do does
doing down during each few for from further had has have having he her here hers him his how i if in into is it its
just me more most my no nor not now of off on once only or other our out over own same she should so some such than
that the their them then there these they this those through to too under until up very was we were what when where
which while who whom why will with would you your yours please ok yes
""".split()) | set(SETTINGS.extra_stopwords)


PASTED_RE = re.compile(r"<pasted_content[^>]*>.*?(?:</pasted_content>|$)", flags=re.DOTALL)
PASTED_LIMIT = 300
# A markdown title followed by a repository or worktree line is a work brief written for an agent.
AGENT_BRIEF_HEADING_RE = re.compile(r"^#\s.+\n+\s*(repo|worktree)\b", flags=re.IGNORECASE)
# Harness markers: only an agent runtime writes them, and only at the head of the turn.
AGENT_CONTEXT_MARKERS = ("[Subagent Context]", "Background (from the session that started this one):") + SETTINGS.extra_agent_context_markers
AGENT_MARKER_HEAD = 300


def split_pasted(text):
    """Separate what the person typed from what they pasted: a paste is context, not a request."""
    text = str(text)
    pasted = [match.group(0) for match in PASTED_RE.finditer(text)]
    own = PASTED_RE.sub(" ", text).strip(" \n\"'")
    if not pasted or not own:
        return text, ""
    inner = " ".join(re.sub(r"</?pasted_content[^>]*>", " ", chunk) for chunk in pasted)
    return own, " ".join(inner.split())[:PASTED_LIMIT]


def looks_like_agent_brief(text):
    text = str(text).strip()
    head = text[:AGENT_MARKER_HEAD]
    return bool(AGENT_BRIEF_HEADING_RE.match(text)) or any(marker in head for marker in AGENT_CONTEXT_MARKERS)


class ExtractionFailure(Exception):
    """Raised when no configured extraction provider completes a batch."""


def parse_datetime(value):
    if isinstance(value, (int, float)):
        stamp = float(value)
        if stamp > 100000000000:
            stamp /= 1000.0
        return dt.datetime.fromtimestamp(stamp, tz=dt.timezone.utc)
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        value_dt = dt.datetime.fromisoformat(text)
    except ValueError:
        return None
    if value_dt.tzinfo is None:
        value_dt = value_dt.replace(tzinfo=dt.timezone.utc)
    return value_dt.astimezone(dt.timezone.utc)


def iso_datetime(value):
    value_dt = parse_datetime(value)
    if value_dt is None:
        return ""
    return value_dt.isoformat(timespec="seconds").replace("+00:00", "Z")


def normalized_text(text):
    text = unicodedata.normalize("NFKC", str(text)).casefold()
    return re.sub(r"\s+", " ", text).strip()


def text_tokens(text):
    words = re.findall(r"[^\W_]+", normalized_text(text))
    return {word for word in words if len(word) >= 4 and word not in STOPWORDS}


def similarity(left, right):
    a = text_tokens(left)
    b = text_tokens(right)
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def content_text(value):
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "\n".join(
            str(block.get("text", "")) for block in value
            if isinstance(block, dict) and block.get("type") == "text"
        )
    return ""


def prefilter_reason(text):
    cleaned = str(text or "").strip()
    if len(cleaned) < 3:
        return "under_3_characters"
    folded = cleaned.casefold()
    for prefix in PREFILTER_PREFIXES:
        if folded.startswith(prefix):
            return "prefix:" + prefix
    return None


def source_file_window(path, start_dt):
    try:
        modified = dt.datetime.fromtimestamp(path.stat().st_mtime, tz=dt.timezone.utc)
    except OSError:
        return False
    return modified >= start_dt


def in_window(message_dt, start_dt, end_dt):
    return message_dt is not None and start_dt <= message_dt <= end_dt


def make_message(source, channel, session, message_id, timestamp, text):
    timestamp_dt = parse_datetime(timestamp)
    if timestamp_dt is None:
        return None
    text = str(text or "").strip()
    if not text:
        return None
    return {
        "source": source,
        "channel": channel,
        "session": str(session or "")[:80],
        "msg_id": str(message_id or ""),
        "ts": iso_datetime(timestamp_dt),
        "text": text,
        "_dt": timestamp_dt,
        "src": [{"ts": iso_datetime(timestamp_dt), "msg_id": str(message_id or "")}],
    }


def claude_turn_origin(record):
    """Who wrote a Claude Code user turn, from origin.kind or turnOrigin; None in old transcripts without them."""
    origin = record.get("origin")
    return (origin.get("kind") if isinstance(origin, dict) else None) or record.get("turnOrigin")


def claude_text_is_ignored(text):
    return (
        text.startswith("<system-reminder>")
        or text.startswith("<command-")
        or text.startswith("<local-command")
        or "tool_use_id" in text
        or text.startswith("This session is being continued")
        or text.startswith(MACHINE_PROMPT_PREFIXES)
    )


def parse_secondary_context(text):
    """The JSON object the relay writes after the context marker: sender, message_id, conversation_label."""
    marker = SETTINGS.secondary_context_marker
    position = text.rfind(marker)
    if position < 0:
        return None
    start = text.find("{", position + len(marker))
    if start < 0:
        return None
    try:
        value, _ = json.JSONDecoder().raw_decode(text[start:])
    except (json.JSONDecodeError, TypeError):
        return None
    return value if isinstance(value, dict) else None


def secondary_body(text):
    """What the person wrote: the text after the last code fence, without history blocks and System/Delivery lines."""
    fence = chr(96) * 3
    if fence not in text:
        return ""
    body = text.rsplit(fence, 1)[-1]
    lines = []
    in_history = False
    for line in body.splitlines():
        folded = line.strip().casefold()
        if folded.startswith(("recent chat history:", "chat history since last reply")):
            in_history = True
            continue
        if in_history:
            if re.match(r"^\s*(System|Delivery):", line, flags=re.IGNORECASE):
                in_history = False
            continue
        if re.match(r"^\s*(System|Delivery):", line, flags=re.IGNORECASE):
            continue
        lines.append(line)
    return "\n".join(lines).strip()


def project_jsonl_paths(stats):
    paths = []
    try:
        with os.scandir(PROJECTS) as projects:
            project_names = sorted(entry.name for entry in projects)
    except OSError:
        stats["discarded_by_reason"]["projects_directory_unavailable"] += 1
        return paths
    for project_name in project_names:
        project_path = PROJECTS / project_name
        try:
            if not project_path.is_dir():
                continue
            with os.scandir(project_path) as entries:
                for entry in entries:
                    try:
                        if entry.name.endswith(".jsonl") and entry.is_file():
                            paths.append(Path(entry.path))
                    except OSError:
                        stats["discarded_by_reason"]["project_entry_unavailable"] += 1
        except OSError:
            stats["discarded_by_reason"]["project_directory_unavailable"] += 1
    return sorted(paths)


def record_secondary_sender(stats, timestamp, message_id, sender_id):
    key = iso_datetime(timestamp) + "|" + str(message_id or "")
    stats["secondary_sender_by_message"][key] = str(sender_id or "")


def record_discard(stats, reason, source=None, message_id=None, category=None):
    stats["discarded_by_reason"][reason] += 1
    item = {"source": source or "", "msg_id": str(message_id or "")}
    if category == "prefilter":
        stats["excluded_for_prefilter"].append(item)
    elif category == "secondary_sender":
        stats["excluded_secondary_senders"].append(item)


def collect_claude(start_dt, end_dt, stats, cursors=None, skipped_ids=None, exclude_sources=None):
    messages = []
    cursors = cursors or {}
    skipped_ids = skipped_ids or {}
    exclude_sources = exclude_sources or set()
    for path in project_jsonl_paths(stats):
        source = "secondary" if path.parent.name.startswith(SECONDARY_PREFIXES) else "claude"
        if source in exclude_sources:
            continue
        source_start = cursors.get(source, start_dt)
        if not source_file_window(path, source_start):
            stats["files_skipped_mtime"][source] += 1
            continue
        try:
            handle = path.open("r", encoding="utf-8", errors="replace")
        except OSError:
            stats["discarded_by_reason"]["file_unreadable"] += 1
            continue
        with handle:
            previous_turn = ""
            for line_number, line in enumerate(handle, 1):
                try:
                    record = json.loads(line)
                except (json.JSONDecodeError, TypeError):
                    stats["discarded_by_reason"]["jsonl_malformed"] += 1
                    continue
                if record.get("type") == "assistant" and not record.get("isSidechain"):
                    spoken = content_text((record.get("message") or {}).get("content")).strip()
                    if spoken:
                        previous_turn = spoken
                    continue
                if record.get("type") != "user" or record.get("isMeta") or record.get("isSidechain"):
                    continue
                message = record.get("message") or {}
                text = content_text(message.get("content"))
                # Only turns a person typed lose the block. Agent turns behind it (cross-session messages, events,
                # side-session briefs) stay out: they nearly doubled the number of extraction batches.
                if source == "claude" and claude_turn_origin(record) == "human":
                    text = SYSTEM_REMINDER_BLOCK.sub("", text)
                text = text.strip()
                raw_timestamp = parse_datetime(record.get("timestamp"))
                if not text.strip():
                    if in_window(raw_timestamp, source_start, end_dt):
                        update_raw_max(stats["raw_max"], source, raw_timestamp, record.get("uuid"))
                    continue
                if source == "claude":
                    msg_id = record.get("uuid") or record.get("id") or f"{path.stem}:{line_number}"
                    timestamp = record.get("timestamp")
                    if in_window(raw_timestamp, source_start, end_dt):
                        update_raw_max(stats["raw_max"], source, raw_timestamp, msg_id)
                    if claude_text_is_ignored(text):
                        record_discard(stats, "claude_extract_filter", source, msg_id)
                        continue
                    channel = "claude"
                else:
                    context = parse_secondary_context(text)
                    if not context:
                        if in_window(raw_timestamp, source_start, end_dt):
                            update_raw_max(stats["raw_max"], source, raw_timestamp, record.get("uuid"))
                            record_secondary_sender(stats, raw_timestamp, record.get("uuid"), "")
                        record_discard(stats, "secondary_no_context", source, record.get("uuid"), "secondary_sender")
                        continue
                    sender = context.get("sender") or {}
                    sender_id = str(sender.get("id", "")) if isinstance(sender, dict) else ""
                    msg_id = context.get("message_id")
                    msg_id = msg_id or record.get("uuid")
                    if in_window(raw_timestamp, source_start, end_dt):
                        update_raw_max(stats["raw_max"], source, raw_timestamp, msg_id)
                        record_secondary_sender(stats, raw_timestamp, msg_id, sender_id)
                    # No owner ids configured = no filter by sender: every sender counts as the user.
                    if OWNER_IDS and sender_id not in OWNER_IDS:
                        record_discard(stats, "secondary_sender_not_owner", source, msg_id, "secondary_sender")
                        continue
                    if not context.get("message_id"):
                        record_discard(stats, "secondary_missing_message_id", source, msg_id, "secondary_sender")
                        continue
                    text = secondary_body(text)
                    if not text:
                        record_discard(stats, "secondary_empty_body", source, msg_id, "secondary_sender")
                        continue
                    timestamp = record.get("timestamp")
                    conversation_label = context.get("conversation_label")
                    # A sender id that starts with "+" is a phone number (direct message), anything else a chat user.
                    channel = "phone" if sender_id.startswith("+") else "chat"
                    if channel == "chat" and conversation_label:
                        channel += " - " + str(conversation_label)
                    if msg_id in stats["secondary_message_ids"]:
                        record_discard(stats, "secondary_duplicate_message_id", source, msg_id)
                        continue
                    stats["secondary_message_ids"].add(msg_id)
                msg = make_message(source, channel, path.stem[:8], msg_id, timestamp, text)
                if msg is not None:
                    # A turn sent through the SDK (delegate, spawn_agent, a relayed claude-cli) is written by an agent:
                    # Claude Code marks it turnOrigin=sdk, while a person typing in the desktop app gets turnOrigin=human.
                    # Recent transcripts name the author in origin.kind / turnOrigin: anything but "human" (scheduled,
                    # peer, task-notification) is an agent.
                    origin = claude_turn_origin(record) if source == "claude" else None
                    by_agent = source == "claude" and (
                        (origin is not None and origin != "human")
                        or record.get("entrypoint") == "sdk-cli"
                        or record.get("turnOrigin") == "sdk"
                        or looks_like_agent_brief(text)
                    )
                    msg["origin"] = "agent" if by_agent else "person"
                    msg["project"] = path.parent.name
                    msg["previous"] = previous_turn[-PREVIOUS_TURN_LIMIT:]
                if msg is None:
                    record_discard(stats, "message_missing_timestamp_or_text", source, msg_id)
                    continue
                if not in_window(msg["_dt"], source_start, end_dt):
                    record_discard(stats, "message_outside_window", source, msg_id)
                    continue
                if msg["_dt"] == source_start and msg_id in skipped_ids.get(source, set()):
                    continue
                stats["messages_seen_by_source"][source] += 1
                reason = prefilter_reason(text)
                if reason:
                    record_discard(stats, "prefilter:" + reason, source, msg_id, "prefilter")
                    continue
                messages.append(msg)
    return messages


def collect_person_claude(start_dt, end_dt, stats=None):
    """The messages a person really typed in Claude Code sessions (whole text, in time order).
    Reuses the registry reader: no tool_result, no system-reminder (stripped from human turns), no subagents
    (isSidechain), no sessions born from cron or from agents (non-human origin/turnOrigin, sdk-cli), no briefs pasted by agents."""
    stats = stats if stats is not None else new_stats()
    found = collect_claude(start_dt, end_dt, stats, cursors={"claude": start_dt, "secondary": start_dt}, exclude_sources={"secondary"})
    return [message for message in deduplicate_messages(found) if message.get("origin") == "person"]


def collect_topics(start_dt, end_dt, stats, source_start=None, skipped_ids=None, exclude=False):
    if exclude or not TOPICS_DB.exists():
        if not exclude:
            stats["discarded_by_reason"]["topics_database_missing"] += 1
        return []
    source_start = source_start or start_dt
    skipped_ids = skipped_ids or set()
    uri = "file:" + str(TOPICS_DB).replace("?", "%3F") + "?mode=ro"
    connection = None
    try:
        connection = sqlite3.connect(uri, uri=True, timeout=5)
        connection.row_factory = sqlite3.Row
        columns = {row[1] for row in connection.execute("PRAGMA table_info(messages)")}
        time_column = next((key for key in ("timestamp", "created_at", "ts") if key in columns), None)
        content_column = next((key for key in ("content", "text", "body") if key in columns), None)
        session_column = "session_key" if "session_key" in columns else "id"
        id_column = "id" if "id" in columns else session_column
        if not time_column or not content_column or "role" not in columns:
            stats["discarded_by_reason"]["topics_schema_unrecognized"] += 1
            return []
        query = (
            f"SELECT {id_column}, {session_column}, {time_column}, {content_column} "
            f"FROM messages WHERE role = ? AND {time_column} >= ? AND {time_column} <= ?"
        )
        rows = connection.execute(
            query, ("user", iso_datetime(source_start), iso_datetime(end_dt))
        ).fetchall()
        messages = []
        for row in rows:
            msg_id = str(row[0] or "")
            timestamp = row[2]
            text = row[3] if isinstance(row[3], str) else json.dumps(row[3], ensure_ascii=False)
            msg = make_message("topics", "topics", row[1], msg_id, timestamp, text)
            if msg is None:
                record_discard(stats, "message_missing_timestamp_or_text", "topics", msg_id)
                continue
            update_raw_max(stats["raw_max"], "topics", msg["_dt"], msg_id)
            if not in_window(msg["_dt"], source_start, end_dt):
                record_discard(stats, "message_outside_window", "topics", msg_id)
                continue
            if msg["_dt"] == source_start and msg_id in skipped_ids:
                continue
            stats["messages_seen_by_source"]["topics"] += 1
            reason = prefilter_reason(text)
            if reason:
                record_discard(stats, "prefilter:" + reason, "topics", msg_id, "prefilter")
                continue
            messages.append(msg)
        return messages
    except sqlite3.Error:
        stats["discarded_by_reason"]["topics_read_error"] += 1
        return []
    finally:
        if connection is not None:
            connection.close()


def deduplicate_messages(messages):
    groups = []
    by_text = collections.defaultdict(list)
    for message in sorted(messages, key=lambda item: (item["_dt"], PRIORITY[item["source"]], item["msg_id"])):
        key = normalized_text(message["text"])[:300]
        match = None
        for group in by_text[key]:
            if abs((message["_dt"] - group["_anchor"]).total_seconds()) <= 120:
                match = group
                break
        if match is None:
            match = {"_anchor": message["_dt"], "_primary": dict(message), "_sources": list(message["src"])}
            groups.append(match)
            by_text[key].append(match)
            continue
        known = {(item["ts"], item["msg_id"]) for item in match["_sources"]}
        for item in message["src"]:
            pair = (item["ts"], item["msg_id"])
            if pair not in known:
                match["_sources"].append(item)
                known.add(pair)
        if PRIORITY[message["source"]] > PRIORITY[match["_primary"]["source"]]:
            match["_primary"] = dict(message)
    result = []
    for group in groups:
        primary = group["_primary"]
        primary["src"] = sorted(group["_sources"], key=lambda item: (item["ts"], item["msg_id"]))
        result.append(primary)
    return sorted(result, key=lambda item: (item["_dt"], item["source"], item["msg_id"]))


def truncate_message(text, limit=800):
    text = str(text)
    if len(text) <= limit:
        return text
    marker = "\n[...]\n"
    room = limit - 2 * len(marker)
    head = min(240, room // 3)
    tail = min(200, room // 3)
    middle_room = room - head - tail
    action = re.search(r"\b(implement|write|create|modify|change|fix|run|prepare|deliver|deploy|commit|do|proceed)\b", text, flags=re.IGNORECASE)
    if action and action.start() > head and action.start() < len(text) - tail:
        left = max(head, action.start() - middle_room // 3)
        right = min(len(text) - tail, left + middle_room)
        left = max(head, right - middle_room)
        return text[:head] + marker + text[left:right] + marker + text[-tail:]
    side = max(1, room // 2)
    return text[:side] + marker + text[-side:]


def batch_item_for(message):
    own, pasted = split_pasted(message["text"])
    item = {"i": 0, "text": truncate_message(own), "origin": message.get("origin", "person")}
    if pasted:
        item["pasted"] = pasted
    if message.get("previous"):
        item["previous_reply"] = message["previous"]
    return item


def make_batches(messages):
    batches = []
    current = []
    size = 900
    for message in messages:
        item = dict(batch_item_for(message), i=len(current))
        estimate = max(1, (len(item["text"]) + len(item.get("previous_reply", "")) + len(item.get("pasted", "")) + 3) // 4) + 20
        if current and (len(current) >= MAX_BATCH_MESSAGES or size + estimate > BATCH_TOKEN_BUDGET):
            batches.append(current)
            current = []
            size = 900
            item["i"] = 0
        current.append((message, item))
        size += estimate
    if current:
        batches.append(current)
    return batches


def prompt_for(batch):
    instructions = (
        "You extract requests, decisions and rules that a person wrote to their coding agents. "
        "For each numbered message return zero or more concrete entries, in the language of the message, "
        "each with the fields i, author (user or session), type "
        "(request, decision or rule), text (at most 200 characters, says what has to be done). "
        "previous_reply, when present, is the agent's last reply before the message: "
        "use it only to understand what the person is answering, never extract anything from it. "
        "pasted, when present, is text the person copied from elsewhere (an agent's message or somebody else's): "
        "it is context only, extract only what the person asks for in the text field. "
        "origin=agent means an agent wrote the message to another agent: author=session. "
        "An entry is: an order or an invitation to do something (even without an imperative verb), "
        "a proposal for action phrased as a question ('shall we send it to X?', 'why not do it all automatically?'), "
        "an objection that asks for a change ('2%? isn't that low? can't it do 10-15?'), "
        "the report of a problem the agent has to fix ('I still see many sessions', 'I don't see the latest ones'), "
        "a choice or an assignment ('X does sales, Y does development' is a decision), "
        "something still missing that has to be done, a practical question that asks for an action or a check "
        "('can I get a refund for the flight?'), a question that proposes a tool or a different way of working "
        "('isn't there a manager that shows everything?'), a judgement that discards a path ('X is useless, Y first'). "
        "A message that starts with ok or yes but goes on with directions or criteria is not a confirmation: extract the directions. "
        "'I did not understand' said to the agent about what is left to do is a request to explain the state plainly: extract it. "
        "A concrete proposal of terms with a number (hours, shares, prices: 'let's say 3 days a month?', "
        "'we keep a 40% minimum') is a proposed decision: extract it even when phrased as a question. "
        "A short answer that picks among the options offered in previous_reply is a decision: extract it. "
        "Zero entries for: one-word answers or confirmations (ok, yes, go, 'if it is great ok'), "
        "pure questions of information, status or opinion to the agent ('is there a risk of X?', 'what is missing?', "
        "'where do I log in?', 'did you study X?', 'can I use X on my phone?', 'but shouldn't you do it?'), "
        "hypotheses and thinking aloud ('if there is no money we pay nothing, right?'), "
        "remarks that say something is already done or fine, "
        "exclamations and comments with no work in them ('what a mess'), small talk, pasted text with no request. "
        "When unsure between a question of information and a request, look at previous_reply: "
        "if the person objects to or corrects what the agent proposed, it is a request. "
        "If a message holds a concrete request, even together with a lot of context, extract it; "
        "do not leave it out only because the message is short or the batch holds other messages. "
        "The field i must repeat exactly the zero-based index of the input. Do not invent details. "
        "Return only JSON: {\"items\":[...]} ."
    )
    return instructions, json.dumps({"messages": [item for _, item in batch]}, ensure_ascii=False)


def cache_text(message):
    return chr(0).join((
        truncate_message(message["text"]),
        message.get("origin", "person"),
        str(message.get("previous", ""))[-PREVIOUS_TURN_LIMIT:],
    ))


def cache_key(text, model, batch_size):
    parts = (
        PROMPT_VERSION,
        "token_budget=" + str(BATCH_TOKEN_BUDGET),
        "max_batch_messages=" + str(MAX_BATCH_MESSAGES),
        "batch_size=" + str(batch_size),
        model,
        text,
    )
    return hashlib.sha256(chr(0).join(parts).encode("utf-8")).hexdigest()



def load_cache():
    cache = {}
    try:
        with CACHE.open("r", encoding="utf-8") as handle:
            for line in handle:
                try:
                    item = json.loads(line)
                    if item.get("key"):
                        cache[item["key"]] = item
                except (json.JSONDecodeError, TypeError):
                    continue
    except OSError:
        pass
    return cache


def append_cache(entries):
    if not entries:
        return
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    with CACHE.open("a", encoding="utf-8") as handle:
        for entry in entries:
            handle.write(json.dumps(entry, ensure_ascii=False, separators=(",", ":")) + "\n")


def keychain_secret(service):
    command = ["security", "find-generic-password", "-s", service, "-w"]
    for attempt in range(2):
        try:
            result = subprocess.run(command, capture_output=True, text=True, timeout=KEYCHAIN_TIMEOUT_S, check=False)
            break
        except subprocess.TimeoutExpired:
            if attempt == 1:
                raise RuntimeError(f"Keychain lookup timed out twice ({KEYCHAIN_TIMEOUT_S} s per attempt)") from None
        except OSError:
            raise RuntimeError("could not start the Keychain lookup") from None
    if result.returncode == KEYCHAIN_ITEM_NOT_FOUND:
        return ""
    if result.returncode != 0:
        raise RuntimeError(f"Keychain lookup failed (exit {result.returncode})")
    return result.stdout.strip()


def retry_delay(value, default=20.0):
    if not value:
        return default
    try:
        return max(0.0, float(value))
    except ValueError:
        try:
            when = email.utils.parsedate_to_datetime(value)
            if when.tzinfo is None:
                when = when.replace(tzinfo=dt.timezone.utc)
            return max(0.0, (when - dt.datetime.now(dt.timezone.utc)).total_seconds())
        except (TypeError, ValueError, OverflowError):
            return 20.0


def response_json(response):
    payload = json.loads(response)
    if not isinstance(payload, dict):
        raise ValueError("invalid provider response")
    choice = payload.get("choices", [{}])[0]
    content = (choice.get("message") or {}).get("content", "")
    if isinstance(content, list):
        content = "".join(part.get("text", "") for part in content if isinstance(part, dict))
    content = str(content).strip()
    if content.startswith("```"):
        content = re.sub(r"^```(?:json)?\s*|\s*```$", "", content, flags=re.IGNORECASE)
    parsed = json.loads(content)
    if isinstance(parsed, list):
        parsed = {"items": parsed}
    if isinstance(parsed, dict):
        response_items(parsed)
        return parsed, payload.get("usage") or {}
    raise ValueError("LLM response is not JSON")


def connection_failure(error):
    """Names the real cause of a connection failure. "network unavailable" is only right when the network is really
    missing (name not resolved, connection refused, network unreachable): a slow provider (read timeout) or a
    connection closed by the provider must not be mistaken for a missing network, it sends the reader to the wrong fault."""
    cause = error.reason if isinstance(error, urllib.error.URLError) else error
    detail = type(cause).__name__ + ": " + str(cause)[:120]
    if isinstance(cause, (TimeoutError, socket.timeout)) or "timed out" in str(cause):
        return "timeout after " + str(PROVIDER_TIMEOUT_S) + " s, the provider did not answer in time (" + detail + ")"
    if isinstance(cause, (socket.gaierror, ConnectionRefusedError)) or getattr(cause, "errno", None) in (errno.ENETUNREACH, errno.EHOSTUNREACH, errno.ENETDOWN):
        return "network unavailable (" + detail + ")"
    return "connection closed by the provider (" + detail + ")"


def call_provider(provider, batch, usage):
    name, model, url, service = provider
    try:
        secret = keychain_secret(service)
    except RuntimeError as error:
        raise RuntimeError(name + ": " + str(error)) from None
    if not secret:
        raise RuntimeError(name + ": API key missing from the keychain")
    system_prompt, user_prompt = prompt_for(batch)
    body = json.dumps({
        "model": model,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        "response_format": {"type": "json_object"},
        "temperature": 0,
    }).encode("utf-8")
    request = urllib.request.Request(
        url, data=body, method="POST",
        # Cloudflare (Groq) answers 403/1010 to the python-urllib User-Agent: an explicit one is needed
        headers={"Authorization": "Bearer " + secret, "Content-Type": "application/json",
                 "User-Agent": "request-registry/1.0"},
    )
    attempt = 0
    while True:
        usage[name]["requests"] += 1
        try:
            with urllib.request.urlopen(request, timeout=PROVIDER_TIMEOUT_S) as response:
                result = response.read().decode("utf-8", errors="replace")
            envelope = json.loads(result)
            provider_usage = {}
            if isinstance(envelope, dict):
                provider_usage = envelope.get("usage") or {}
            if isinstance(provider_usage, dict):
                in_tokens = provider_usage.get("prompt_tokens", provider_usage.get("input_tokens", 0))
                out_tokens = provider_usage.get("completion_tokens", provider_usage.get("output_tokens", 0))
                usage[name]["input_tokens"] += int(in_tokens or 0)
                usage[name]["output_tokens"] += int(out_tokens or 0)
            parsed, _ = response_json(result)
            return parsed, model
        except urllib.error.HTTPError as error:
            status = error.code
            if status == 429 or 500 <= status <= 599:
                limit = RATE_LIMIT_RETRIES if status == 429 else RETRY_LIMIT
                detail = ""
                if status == 429:
                    try:
                        detail = error.read().decode("utf-8", errors="replace")
                    except OSError:
                        detail = ""
                # a daily quota does not free up within a night run: waiting only burns the deadline
                if "PerDay" in detail or "per day" in detail.lower():
                    raise RuntimeError(name + ": HTTP 429 (daily quota exhausted)") from None
                if attempt + 1 < limit:
                    # 429 without Retry-After: the limit is in tokens per minute, 20 s are not enough to free it
                    time.sleep(retry_delay(error.headers.get("Retry-After"), 65.0 if status == 429 else 20.0))
                    attempt += 1
                    continue
                raise RuntimeError(name + ": HTTP " + str(status)) from None
            raise RuntimeError(name + ": HTTP " + str(status)) from None
        except (urllib.error.URLError, http.client.HTTPException, OSError) as error:
            # a connection failure is retried; the real reason stays in the message
            timed_out = isinstance(getattr(error, "reason", error), (TimeoutError, socket.timeout)) or "timed out" in str(error)
            if attempt + 1 < RETRY_LIMIT and not timed_out:  # a provider that does not answer in 60 s is not repeated: the next one is tried
                time.sleep(retry_delay(None))
                attempt += 1
                continue
            raise RuntimeError(name + ": " + connection_failure(error)) from None
        except (ValueError, KeyError, IndexError, TypeError) as error:
            raise RuntimeError(name + ": invalid response") from None


def response_items(result):
    for key in ("items", "voices", "entries", "extractions"):
        if key in result:
            items = result[key]
            if not isinstance(items, list):
                raise ValueError("the field " + key + " is not a list")
            return items
    raise ValueError("the response holds no list of items")


def validate_items(result, count):
    items = response_items(result)
    valid = []
    for item in items:
        if not isinstance(item, dict):
            continue
        try:
            index = int(item.get("i", item.get("index")))
        except (ValueError, TypeError):
            if count == 1:
                index = 0
            else:
                continue
        if index < 0 or index >= count:
            continue
        author = str(item.get("author", "")).casefold().strip()
        kind = str(item.get("type", item.get("kind", ""))).casefold().strip()
        text = re.sub(r"\s+", " ", str(item.get("text", ""))).strip()
        author = {"owner": "user", "human": "user", "agent": "session"}.get(author, author)
        if author not in {"user", "session"} or kind not in {"request", "decision", "rule"}:
            continue
        if len(text) < 3:
            continue
        valid.append({"i": index, "author": author, "type": kind, "text": text[:200]})
    return valid


def extract_items(messages, stats):
    if not messages:
        return [[] for _ in messages]
    cache = load_cache()
    result_by_message = {}
    missing = []
    for message in messages:
        cached = None
        for model in (GEMINI_MODEL, GROQ_MODEL):
            for batch_size in range(1, MAX_BATCH_MESSAGES + 1):
                candidate = cache.get(cache_key(cache_text(message), model, batch_size))
                if candidate is not None and isinstance(candidate.get("items"), list):
                    cached = candidate
                    break
            if cached is not None:
                break
        if cached is not None:
            result_by_message[id(message)] = cached["items"]
            stats["llm"]["cache"]["messages"] += 1
        else:
            missing.append(message)
    known = {
        "gemini": ("gemini", GEMINI_MODEL, GEMINI_URL, PROVIDERS["gemini"]["keychain_service"]),
        "groq": ("groq", GROQ_MODEL, GROQ_URL, PROVIDERS["groq"]["keychain_service"]),
    }
    providers = [known[name] for name in PROVIDER_ORDER]
    dead_reason = {}  # why each dead provider died: later batches skip it, but the final error must still name it
    dead = set()  # a provider that ran out of attempts on one batch is not tried on the others: with a provider returning 503 every batch cost 2 minutes
    def request_batch(batch):
        mapped = [item for _, item in batch]
        failures = []
        for provider in providers:
            if provider[0] in dead:
                failures.append(dead_reason[provider[0]])
                continue
            try:
                parsed_result, used_model = call_provider(provider, batch, stats["llm"]["providers"])
                raw_items = response_items(parsed_result)
                parsed_items = validate_items(parsed_result, len(mapped))
                sample_keys = sorted(raw_items[0].keys()) if raw_items and isinstance(raw_items[0], dict) else []
                stats["llm"]["response_shapes"].append({
                    "top_level_keys": sorted(parsed_result.keys()),
                    "item_count": len(raw_items),
                    "item_keys": sample_keys,
                })
                by_index = collections.defaultdict(list)
                for item in parsed_items:
                    by_index[item["i"]].append({
                        "author": item["author"], "type": item["type"], "text": item["text"],
                    })
                return by_index, used_model
            except (RuntimeError, ValueError, TypeError) as error:
                failures.append(str(error))
                # only a quota or an HTTP failure retires the provider for the run; a timeout or an
                # invalid answer hits one batch and must not push every later batch onto the other provider's quota
                if "HTTP" in str(error):
                    dead_reason[provider[0]] = str(error)
                    dead.add(provider[0])
        raise ExtractionFailure("; ".join(failures) or "every provider already failed in this run")

    for batch in make_batches(missing):
        by_index, used_model = request_batch(batch)
        retry_messages = []
        batch_cache_additions = []
        for index, (message, batch_item) in enumerate(batch):
            items = by_index.get(index, [])
            if not items and len(batch) > 1:
                retry_messages.append(message)
                continue
            result_by_message[id(message)] = items
            batch_cache_additions.append({
                "key": cache_key(cache_text(message), used_model, len(batch)),
                "model": used_model,
                "items": items,
            })
        append_cache(batch_cache_additions)
        for message in retry_messages:
            retry_batch = [(message, dict(batch_item_for(message), i=0))]
            retry_items, retry_model = request_batch(retry_batch)
            items = retry_items.get(0, [])
            result_by_message[id(message)] = items
            append_cache([{
                "key": cache_key(cache_text(message), retry_model, 1),
                "model": retry_model,
                "items": items,
            }])
    return [result_by_message.get(id(message), []) for message in messages]


def brief_title(text):
    text = str(text)
    if "[Subagent Task]" in text:
        text = text.split("[Subagent Task]", 1)[1]
    for line in text.splitlines():
        line = line.strip().lstrip("#").strip()
        if line:
            return line[:200]
    return ""


def build_voices(messages, extracted):
    voices = []
    for message, items in zip(messages, extracted):
        # A work brief always asks for something: when the model returns nothing, its title is the request.
        if not items and message.get("origin") == "agent":
            title = brief_title(message["text"])
            items = [{"type": "request", "text": title}] if title else []
        for index, item in enumerate(items):
            digest = hashlib.sha1((message["source"] + message["msg_id"] + str(index)).encode("utf-8")).hexdigest()[:10]
            voices.append({
                "id": digest,
                "ts": message["ts"],
                "source": message["source"],
                "channel": message["channel"],
                "session": message["session"],
                "src": message["src"],
                # The author comes from the source, not from the model: it confused the two too often.
                "author": "session" if message.get("origin") == "agent" else "user",
                "type": item["type"],
                "text": item["text"][:200],
                "quote": message["text"][:300],
                "link": None,
                "repeats": None,
            })
    return voices


def add_repeat_links(voices, previous):
    history = [item for item in previous if item.get("author") == "user"]
    for voice in voices:
        if voice.get("author") != "user":
            continue
        now = parse_datetime(voice.get("ts"))
        candidates = []
        for old in history:
            old_time = parse_datetime(old.get("ts"))
            if old_time is None or now is None or now - old_time < dt.timedelta(hours=6):
                continue
            score = similarity(voice.get("text", ""), old.get("text", ""))
            if score >= SIMILARITY_THRESHOLD:
                candidates.append((score, old_time, old))
        if candidates:
            old = max(candidates, key=lambda item: (item[0], item[1]))[2]
            voice["repeats"] = old.get("id")
            voice["_repeat_line"] = (
                "You already asked this on " + (parse_datetime(old.get("ts")).strftime("%d/%m") if parse_datetime(old.get("ts")) else "")
                + ": \"" + str(old.get("text", "")) + "\", it ended up in "
                + (str((old.get("link") or {}).get("ref")) if old.get("link") else "no card") + "."
            )


def load_registry():
    latest = {}
    try:
        with REGISTRY.open("r", encoding="utf-8") as handle:
            for line in handle:
                try:
                    item = json.loads(line)
                    if item.get("id"):
                        latest[item["id"]] = item
                except (json.JSONDecodeError, TypeError):
                    continue
    except OSError:
        pass
    return latest


def append_registry(voices):
    if not voices:
        return
    REGISTRY.parent.mkdir(parents=True, exist_ok=True)
    with REGISTRY.open("a", encoding="utf-8") as handle:
        for voice in voices:
            clean = {key: value for key, value in voice.items() if not key.startswith("_")}
            handle.write(json.dumps(clean, ensure_ascii=False, separators=(",", ":")) + "\n")


def read_rules():
    try:
        return [(index, line.strip()) for index, line in enumerate(RULES_FILE.read_text(encoding="utf-8").splitlines(), 1) if line.strip()]
    except OSError:
        return []


def topics_base_urls():
    """Base URLs to try, in order. A configured URL is used alone; otherwise the local server answers either
    over TLS or in clear text depending on its certificates, so both are tried (same as the topics CLI)."""
    if SETTINGS.topics_base_url:
        return [SETTINGS.topics_base_url.rstrip("/")]
    port = 3333
    try:
        state = json.loads(SETTINGS.topics_daemon_state_file.read_text(encoding="utf-8"))
        port = int(state.get("port", port))
    except (OSError, ValueError, TypeError, AttributeError):
        pass
    return ["https://127.0.0.1:%d" % port, "http://127.0.0.1:%d" % port]


def topics_token():
    """Credential for the local API: a keychain item when configured, else the daemon token. Empty = send none
    (the local REST API also answers on loopback without one)."""
    if SETTINGS.topics_token_service:
        command = ["security", "find-generic-password", "-s", SETTINGS.topics_token_service]
        if SETTINGS.topics_token_account:
            command += ["-a", SETTINGS.topics_token_account]
        try:
            result = subprocess.run(command + ["-w"], capture_output=True, text=True, timeout=8, check=False)
        except (OSError, subprocess.TimeoutExpired) as error:
            raise RuntimeError("Topics token unavailable") from error
        if result.returncode != 0 or not result.stdout.strip():
            raise RuntimeError("Topics token unavailable")
        return result.stdout.strip()
    try:
        state = json.loads(SETTINGS.topics_daemon_state_file.read_text(encoding="utf-8"))
        return str(state.get("token") or "")
    except (OSError, ValueError, TypeError, AttributeError):
        return ""


def topics_ssl_context(base):
    if not base.startswith("https://"):
        return None
    if SETTINGS.topics_ca_file and Path(SETTINGS.topics_ca_file).expanduser().exists():
        context = ssl.create_default_context(cafile=str(Path(SETTINGS.topics_ca_file).expanduser()))
        context.verify_flags &= ~ssl.VERIFY_X509_STRICT
        return context
    host = base.split("://", 1)[1].split("/", 1)[0].rsplit(":", 1)[0]
    if host in ("127.0.0.1", "localhost", "[::1]"):
        # The local server signs its own certificate: unverified is acceptable on loopback only, never elsewhere.
        context = ssl.create_default_context()
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE
        return context
    return None


def topics_api(method, path, body=None):
    token = topics_token()
    headers = {"content-type": "application/json", "x-topics-agent": "request-registry"}
    if token:
        headers["x-daemon-token"] = token
    data = json.dumps(body).encode("utf-8") if body is not None else None
    last_error = None
    for base in topics_base_urls():
        request = urllib.request.Request(base + path, method=method, data=data, headers=headers)
        try:
            with urllib.request.urlopen(request, context=topics_ssl_context(base), timeout=15) as response:
                return json.loads(response.read() or b"{}")
        except urllib.error.HTTPError:
            raise  # the server answered: the scheme was right
        except (urllib.error.URLError, OSError) as error:
            last_error = error
    raise RuntimeError("Topics API unreachable: " + str(last_error))


def flatten_tasks(value):
    if isinstance(value, list):
        tasks = value
    elif isinstance(value, dict):
        tasks = value.get("tasks", [])
    else:
        tasks = []
    flattened = []
    stack = list(tasks)
    seen = set()
    while stack:
        task = stack.pop()
        if not isinstance(task, dict):
            continue
        task_id = str(task.get("id", ""))
        if task_id and task_id in seen:
            continue
        if task_id:
            seen.add(task_id)
        flattened.append(task)
        children = task.get("subtasks") or task.get("children") or []
        if isinstance(children, list):
            stack.extend(children)
    return flattened


def load_cards():
    all_tasks = flatten_tasks(topics_api("GET", "/api/all-boards/tasks"))
    board_ids = {str(task.get("projectId")) for task in all_tasks if task.get("projectId")}
    tasks = list(all_tasks)
    for board_id in sorted(board_ids):
        try:
            tasks.extend(flatten_tasks(topics_api("GET", "/api/boards/" + board_id + "/tasks")))
        except Exception:
            continue
    unique = {}
    for task in tasks:
        if not isinstance(task, dict) or not task.get("id"):
            continue
        unique[str(task["id"])] = task
    return [
        {"id": key, "text": str(task.get("title") or task.get("text") or ""),
         "description": str(task.get("description") or ""), "projectId": task.get("projectId")}
        for key, task in unique.items()
    ]


def choose_attachment(voice, cards, rules, include_cards=True):
    candidates = []
    if include_cards:
        for card in cards:
            score = similarity(voice.get("text", ""), card["text"] + " " + card["description"])
            if score >= SIMILARITY_THRESHOLD:
                candidates.append((score, {"type": "existing", "ref": card["id"]}))
    if voice.get("type") == "rule":
        for line_number, line in rules:
            score = similarity(voice.get("text", ""), line)
            if score >= SIMILARITY_THRESHOLD:
                candidates.append((score, {"type": "rule", "ref": RULES_FILE.name + ":" + str(line_number)}))
    return max(candidates, key=lambda item: item[0])[1] if candidates else None


def source_note(voice):
    return "Source: " + str(voice.get("source", "")) + " at " + str(voice.get("ts", ""))


def create_card(voice):
    """Opens a card on the configured board through the local Topics API; returns its id, None when it fails.
    `fingerprint` makes the call idempotent (a repeat becomes a comment on the open twin) and a `message:` source
    is the reason an automatic card needs."""
    if not REQUEST_BOARD:
        return None
    title = re.sub(r"\s+", " ", str(voice.get("text", ""))).strip()[:60]
    body = {
        "text": title,
        "description": str(voice.get("quote", "")) + "\n" + source_note(voice),
        "fingerprint": "registry:" + str(voice["id"]),
        "source": "message:" + str(voice["id"]),
    }
    try:
        result = topics_api("POST", "/api/boards/" + REQUEST_BOARD + "/tasks", body)
    except (RuntimeError, urllib.error.URLError, OSError, ValueError):
        return None
    card_id = result.get("id") if isinstance(result, dict) else None
    return str(card_id) if card_id else None


def comment_card(card_id, voice):
    text = "Follow-up from the same conversation: " + str(voice.get("text", "")) + "\n" + source_note(voice)
    try:
        topics_api("POST", "/api/boards/" + REQUEST_BOARD + "/tasks/" + str(card_id) + "/comments", {"content": text, "quiet": True})
    except Exception:
        return False
    return True


def thread_seeds(previous):
    """Last card per conversation, from the registry: a follow-up in the next run joins it."""
    threads = {}
    for old in previous:
        link = old.get("link") or {}
        stamp = parse_datetime(old.get("ts"))
        if old.get("author") != "user" or link.get("type") not in {"card", "followup"} or stamp is None:
            continue
        current = threads.get(old.get("session"))
        if current is None or stamp > current["last"]:
            threads[old.get("session")] = {"ref": link.get("ref"), "last": stamp, "text": str(old.get("text", ""))}
    return threads


def match_and_create(voices, cards, rules, no_board=False, now=None, threads=None):
    would_create = []
    created = []
    seen_titles = set()
    threads = dict(threads or {})
    # Cards born in this run count as board cards for the voices after them, as they would on the next run.
    run_cards = []
    now = now or dt.datetime.now(dt.timezone.utc)
    for voice in voices:
        attachment = choose_attachment(voice, cards, rules, include_cards=not no_board)
        if attachment:
            voice["link"] = attachment
            continue
        eligible = voice.get("author") == "user" and voice.get("type") in {"request", "decision"}
        voice_time = parse_datetime(voice.get("ts"))
        old_enough = voice_time is not None and now - voice_time > dt.timedelta(minutes=30)
        if not (eligible and old_enough):
            continue
        thread = threads.get(voice.get("session"))
        follows = thread is not None and dt.timedelta(0) <= voice_time - thread["last"] <= THREAD_GAP
        similar = [card for card in run_cards if similarity(voice.get("text", ""), card["text"]) >= SIMILARITY_THRESHOLD]
        if follows or similar:
            target = thread if follows else similar[0]
            if follows:
                thread["last"] = voice_time
            # A "run:" card exists only in this run's memory (replay, or the board was down): the voice stays pending.
            if not str(target["ref"]).startswith("run:"):
                voice["link"] = {"type": "followup", "ref": target["ref"]}
                if not no_board:
                    comment_card(target["ref"], voice)
            continue
        title = str(voice.get("text", ""))[:60]
        title_key = normalized_text(title)
        if title_key in seen_titles:
            continue
        seen_titles.add(title_key)
        candidate = {"id": voice["id"], "title": title, "source": voice.get("source"), "ts": voice.get("ts")}
        would_create.append(candidate)
        ref = "run:" + str(voice["id"])
        if not no_board:
            card_id = create_card(voice)
            if card_id:
                voice["link"] = {"type": "card", "ref": card_id}
                created.append(card_id)
                ref = card_id
        entry = {"ref": ref, "last": voice_time, "text": str(voice.get("text", "")) + " " + str(voice.get("quote", ""))}
        threads[voice.get("session")] = entry
        run_cards.append(entry)
    return would_create, created


def new_stats():
    return {
        "messages_seen_by_source": collections.Counter(),
        "discarded_by_reason": collections.Counter(),
        "files_skipped_mtime": collections.Counter(),
        "excluded_for_prefilter": [],
        "excluded_secondary_senders": [],
        "secondary_sender_by_message": {},
        "secondary_message_ids": set(),
        "messages_by_source": collections.Counter(),
        "voices_by_author_type": collections.Counter(),
        "raw_max": {},
        "llm": {
            "cache": {"messages": 0},
            "response_shapes": [],
            "providers": {
                "gemini": {"requests": 0, "input_tokens": 0, "output_tokens": 0},
                "groq": {"requests": 0, "input_tokens": 0, "output_tokens": 0},
            },
        },
    }


def jsonable_stats(stats, voices, would_create, start_dt, end_dt):
    for voice in voices:
        stats["voices_by_author_type"][(voice["author"], voice["type"])] += 1
    return {
        "window": {"from": iso_datetime(start_dt), "to": iso_datetime(end_dt)},
        "messages_seen_by_source": dict(stats["messages_seen_by_source"]),
        "messages_by_source": dict(stats["messages_by_source"]),
        "files_skipped_mtime": dict(stats["files_skipped_mtime"]),
        "discarded_by_reason": dict(stats["discarded_by_reason"]),
        "excluded_for_prefilter": stats["excluded_for_prefilter"],
        "excluded_secondary_senders": stats["excluded_secondary_senders"],
        "prefilter_prefixes": list(PREFILTER_PREFIXES),
        "secondary_sender_by_message": stats["secondary_sender_by_message"],
        "voices": len(voices),
        "voices_by_author_type": {
            author + ":" + kind: count for (author, kind), count in stats["voices_by_author_type"].items()
        },
        "llm": stats["llm"],
        "would_create": len(would_create),
    }


def write_run_stats(stats, voices, would_create, start_dt, end_dt, status, error=None):
    result = jsonable_stats(stats, voices, would_create, start_dt, end_dt)
    result["run_status"] = status
    if error:
        result["error"] = str(error)
    RUN_STATS.parent.mkdir(parents=True, exist_ok=True)
    RUN_STATS.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def write_jsonl(path, items):
    with path.open("w", encoding="utf-8") as handle:
        for item in items:
            clean = {key: value for key, value in item.items() if not key.startswith("_")}
            handle.write(json.dumps(clean, ensure_ascii=False, separators=(",", ":")) + "\n")


def state_read():
    try:
        value = json.loads(STATE.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def state_write(value):
    STATE.parent.mkdir(parents=True, exist_ok=True)
    temporary = STATE.with_suffix(".json.tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(temporary, STATE)


def update_raw_max(raw_max, source, timestamp, message_id):
    if timestamp is None:
        return
    item = raw_max.setdefault(source, {"ts": timestamp, "msg_ids": set()})
    if timestamp > item["ts"]:
        item["ts"] = timestamp
        item["msg_ids"] = set()
    if timestamp == item["ts"]:
        item["msg_ids"].add(str(message_id or ""))


def scan_window(start_dt, end_dt, exclude_source=None, source_starts=None, cursors=None):
    stats = new_stats()
    source_starts = source_starts or {}
    cursors = cursors or {}
    messages = []
    messages.extend(collect_claude(
        source_starts.get("claude", start_dt), end_dt, stats,
        cursors={"claude": source_starts.get("claude", start_dt), "secondary": source_starts.get("secondary", start_dt)},
        skipped_ids=cursors,
        exclude_sources={exclude_source} if exclude_source in {"claude", "secondary"} else set(),
    ))
    if exclude_source != "topics":
        messages.extend(collect_topics(
            source_starts.get("topics", start_dt), end_dt, stats,
            source_start=source_starts.get("topics", start_dt),
            skipped_ids=(cursors or {}).get("topics", set()),
        ))
    return deduplicate_messages(messages), stats


def replay(args):
    start_dt = parse_datetime(args.start)
    end_dt = parse_datetime(args.to)
    if start_dt is None or end_dt is None or end_dt < start_dt:
        raise ValueError("invalid ISO interval")
    messages, stats = scan_window(
        start_dt, end_dt, exclude_source=args.exclude_source,
        source_starts={"claude": start_dt, "secondary": start_dt, "topics": start_dt},
    )
    stats["messages_by_source"] = collections.Counter(message["source"] for message in messages)
    extracted = extract_items(messages, stats)
    voices = build_voices(messages, extracted)
    history = []
    for voice in voices:
        add_repeat_links([voice], history)
        history.append(voice)
    would_create, _ = match_and_create(voices, [], read_rules(), no_board=True, now=end_dt)
    out = Path(args.out).expanduser()
    out.mkdir(parents=True, exist_ok=True)
    write_jsonl(out / "voices.jsonl", voices)
    write_jsonl(out / "would_create.jsonl", would_create)
    stats_path = out / "stats.json"
    stats_path.write_text(json.dumps(jsonable_stats(stats, voices, would_create, start_dt, end_dt), ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return 0


def run(no_board=False):
    current = dt.datetime.now(dt.timezone.utc)
    state = state_read()
    cursors = state.get("cursor", {}) if isinstance(state.get("cursor"), dict) else {}
    initial_start = current - dt.timedelta(minutes=30)
    starts = {}
    skipped_ids = {}
    bootstrap = {}
    for source in ("claude", "secondary", "topics"):
        data = cursors.get(source, {})
        starts[source] = parse_datetime(data.get("ts")) if isinstance(data, dict) else None
        if starts[source] is None:
            starts[source] = initial_start
            bootstrap[source] = {"ts": iso_datetime(initial_start), "msg_ids": []}
        skipped_ids[source] = set(data.get("msg_ids", [])) if isinstance(data, dict) else set()
    if bootstrap:
        seeded_cursors = dict(cursors)
        seeded_cursors.update(bootstrap)
        state_write({
            "cursor": seeded_cursors,
            "pending": state.get("pending", []),
            "updated_at": iso_datetime(current),
        })
        cursors = seeded_cursors
    stats = new_stats()
    messages = collect_claude(
        min(starts["claude"], starts["secondary"]), current, stats,
        cursors={"claude": starts["claude"], "secondary": starts["secondary"]}, skipped_ids=skipped_ids,
    )
    messages.extend(collect_topics(starts["topics"], current, stats, source_start=starts["topics"], skipped_ids=skipped_ids["topics"]))
    messages = deduplicate_messages(messages)
    stats["messages_by_source"] = collections.Counter(message["source"] for message in messages)
    try:
        extracted = extract_items(messages, stats)
    except ExtractionFailure as error:
        write_run_stats(stats, [], [], min(starts.values()), current, "extraction_failed", error)
        raise
    fresh = build_voices(messages, extracted)
    latest = load_registry()
    known_ids = set(latest)
    fresh = [voice for voice in fresh if voice["id"] not in known_ids]
    previous = list(latest.values())
    repeat_history = list(previous)
    for voice in fresh:
        add_repeat_links([voice], repeat_history)
        repeat_history.append(voice)

    pending_ids = list(state.get("pending", []))
    pending = [latest[item] for item in pending_ids if item in latest]
    candidates = pending + fresh
    if candidates and (no_board or not REQUEST_BOARD):
        # Dry run, or no board configured: voices are registered and stay pending, nothing is read or written on the board.
        cards = []
        board_available = False
    elif candidates:
        try:
            cards = load_cards()
        except Exception:
            print("request-registry: board not readable, voices stay pending", file=sys.stderr)
            cards = []
            board_available = False
        else:
            board_available = True
    else:
        cards = []
        board_available = True
    rules = read_rules()
    would_create, created = match_and_create(
        candidates, cards, rules, no_board=not board_available, now=current, threads=thread_seeds(previous),
    )

    write_run_stats(stats, fresh, would_create, min(starts.values()), current, "complete")

    changed_existing = []
    for voice in pending:
        if voice.get("link"):
            changed_existing.append(voice)
    append_registry(changed_existing + fresh)
    latest.update({voice["id"]: voice for voice in changed_existing + fresh})
    new_pending = [voice["id"] for voice in latest.values() if not voice.get("link")]

    raw_max = stats["raw_max"]
    next_cursor = dict(cursors)
    for source, data in raw_max.items():
        if data["ts"] is None:
            continue
        prior = cursors.get(source, {})
        prior_dt = parse_datetime(prior.get("ts")) if isinstance(prior, dict) else None
        if prior_dt is None or data["ts"] > prior_dt:
            next_cursor[source] = {"ts": iso_datetime(data["ts"]), "msg_ids": sorted(data["msg_ids"])}
        elif data["ts"] == prior_dt:
            old_ids = set(prior.get("msg_ids", [])) if isinstance(prior, dict) else set()
            next_cursor[source] = {"ts": iso_datetime(data["ts"]), "msg_ids": sorted(old_ids | data["msg_ids"])}
    state_write({"cursor": next_cursor, "pending": new_pending, "updated_at": iso_datetime(current)})

    repeat_lines = []
    for voice in fresh:
        line = voice.pop("_repeat_line", None)
        if line:
            repeat_lines.append(line)
    for line in repeat_lines:
        print(line)
    if created:
        print(str(len(created)) + " new cards")
    if not created and not repeat_lines:
        print("nothing new")
    return 0


def message_id_of(label, ts, text):
    """An id that depends only on the message: the same message read again the next night gives the same voices (same id), so no duplicates."""
    return hashlib.sha1(f"{label}|{ts}|{text}".encode("utf-8")).hexdigest()[:16]


def ingest(args):
    """Adds to the registry the requests found in messages that something else already collected and filtered
    (direct messages, chat channels, Topics chats, Claude Code sessions), given as a JSON list of {ts, label, text}.
    Incremental without a cursor: a message already seen has the same key in the extractor cache and the same id in
    the registry, so it is never written twice. It never touches the board."""
    items = json.loads(Path(args.file).read_text(encoding="utf-8"))
    stats = new_stats()
    messages = []
    for item in items:
        text = str(item.get("text") or "").strip()
        label = str(item.get("label") or "")
        if prefilter_reason(text):
            record_discard(stats, "prefilter:" + prefilter_reason(text), "claude", label, "prefilter")
            continue
        source = "claude" if label.startswith("claude-code:") else "topics"
        message = make_message(source, label, label, message_id_of(label, item.get("ts"), text), item.get("ts"), text)
        if message is not None:
            messages.append(message)
    messages = deduplicate_messages(messages)
    stats["messages_by_source"] = collections.Counter(message["source"] for message in messages)
    latest = load_registry()
    repeat_history = list(latest.values())
    added = 0
    # The pace is set by the provider (token per minute, requests per day on free plans), not by the code:
    # a few hundred messages a day take about half an hour. Hence slices, each one written as soon as it is extracted.
    started = time.monotonic()
    for start in range(0, len(messages), INGEST_SLICE):
        if time.monotonic() - started > INGEST_DEADLINE_S:
            print("time is up: the remaining slices wait for the next run")
            break
        chunk = messages[start:start + INGEST_SLICE]
        fresh = [voice for voice in build_voices(chunk, extract_items(chunk, stats)) if voice["id"] not in latest]
        for voice in fresh:
            add_repeat_links([voice], repeat_history)
            repeat_history.append(voice)
            latest[voice["id"]] = voice
        append_registry(fresh)
        added += len(fresh)
    print(f"{added} new rows in the registry ({len(messages)} messages read)")
    return 0


def build_parser():
    parser = argparse.ArgumentParser(description="Registers requests, decisions and rules from several sources.")
    commands = parser.add_subparsers(dest="command", required=True)
    run_parser = commands.add_parser("run", help="incremental scan")
    run_parser.add_argument("--no-board", action="store_true", help="dry run on the board: neither read nor write it, voices stay pending")
    ingest_parser = commands.add_parser("ingest", help="add to the registry the requests of a JSON file of messages, without the board")
    ingest_parser.add_argument("--file", required=True, help="JSON list of {ts, label, text}")
    replay_parser = commands.add_parser("replay", help="replay a fixed window without touching the live registry")
    replay_parser.add_argument("--from", dest="start", required=True)
    replay_parser.add_argument("--to", required=True)
    replay_parser.add_argument("--out", required=True)
    replay_parser.add_argument("--exclude-source", choices=("secondary", "claude", "topics"))
    replay_parser.add_argument("--no-board", action="store_true", help="never reads or writes the board (replay always behaves this way)")
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        if args.command == "replay":
            return replay(args)
        if args.command == "ingest":
            return ingest(args)
        return run(no_board=args.no_board)
    except ExtractionFailure as error:
        print("request-registry: extraction failed, cursor unchanged (" + str(error) + ")", file=sys.stderr)
        return 4
    except (OSError, ValueError, sqlite3.Error) as error:
        print("request-registry: " + str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
