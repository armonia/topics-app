#!/usr/bin/env python3
"""Loads whatever may have carried out a request: cards (also closed and archived), sessions, commits.
Read-only: the Topics database is opened read-only, transcripts and git are only read."""
import datetime as dt
import json
import sqlite3
import subprocess
from pathlib import Path

import registry

TEXT_LIMIT = 600
# Planning and asking are not doing: a turn that only writes a todo list, asks a question or loads a skill has not executed anything.
NON_WORK_TOOLS = ("TodoWrite", "AskUserQuestion", "Skill", "ExitPlanMode", "update_plan")
# Repositories whose commit messages may cite a request id (config key commit_repos; empty = no commit evidence).
COMMIT_REPOS = registry.SETTINGS.commit_repos


def load_cards(since, db=None):
    """Every card born from `since` on, with its first comments: they hold the proof and the references to the request."""
    db = db or registry.TOPICS_DB
    con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
    con.row_factory = sqlite3.Row
    cards = {}
    for row in con.execute("select id, text, description, status, archived, delivery_commit, landing_state, created_source, created_at "
                           "from tasks where created_at >= ?", (since.strftime("%Y-%m-%dT%H:%M:%S"),)):
        cards[row["id"]] = {"id": row["id"], "text": row["text"], "description": row["description"] or "", "status": row["status"],
                            "archived": bool(row["archived"]), "deliveryCommit": row["delivery_commit"], "landingState": row["landing_state"],
                            "created_source": row["created_source"] or "", "created_at": row["created_at"], "recentComments": []}
    for row in con.execute("select task_id, content from task_comments where created_at >= ? order by created_at",
                           (since.strftime("%Y-%m-%dT%H:%M:%S"),)):
        card = cards.get(row["task_id"])
        if card is not None and len(card["recentComments"]) < 30:
            card["recentComments"].append({"content": str(row["content"])[:TEXT_LIMIT]})
    con.close()
    return cards


def topic_sessions(since, until, db=None):
    db = db or registry.TOPICS_DB
    con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
    sessions = {}
    for key, ts, content, tools in con.execute(
            "select session_key, timestamp, content, tool_calls from messages where role = 'assistant' and timestamp >= ? and timestamp <= ?",
            (since.strftime("%Y-%m-%dT%H:%M:%S"), until.strftime("%Y-%m-%dT%H:%M:%S"))):
        stamp = registry.parse_datetime(ts)
        if stamp is None:
            continue
        has_tools = bool(tools) and str(tools).strip() not in ("", "[]", "null")
        sessions.setdefault(key, {"id": key, "turns": []})["turns"].append(
            {"ts": stamp, "role": "assistant", "text": str(content or "")[:TEXT_LIMIT], "tools": has_tools})
    # A "sub-agent finished" turn says the session made an agent work: that is work, even if the reply is empty.
    # The text that marks it depends on the agent runtime, so it comes from the config (empty = not looked for).
    done_prefix = registry.SETTINGS.secondary_subagent_done_prefix
    if done_prefix:
        escaped = done_prefix.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        for key, ts in con.execute(
                "select session_key, timestamp from messages where role = 'user' and content like ? escape '\\' and timestamp >= ? and timestamp <= ?",
                (escaped + "%", since.strftime("%Y-%m-%dT%H:%M:%S"), until.strftime("%Y-%m-%dT%H:%M:%S"))):
            stamp = registry.parse_datetime(ts)
            if stamp is not None:
                sessions.setdefault(key, {"id": key, "turns": []})["turns"].append({"ts": stamp, "role": "assistant", "text": "", "tools": True})
    con.close()
    return [dict(s, first=min(t["ts"] for t in s["turns"]), last=max(t["ts"] for t in s["turns"])) for s in sessions.values()]


def claude_session(label):
    """The Claude Code session of a request: 'claude-code:<folder>/<uuid8>' -> its transcript."""
    if not label or not label.startswith("claude-code:") or "/" not in label:
        return None
    prefix = label.rsplit("/", 1)[1]
    paths = list(registry.PROJECTS.glob("*/" + prefix + "*.jsonl"))
    if not paths:
        return None
    turns = []
    for line in open(paths[0], encoding="utf-8", errors="replace"):
        try:
            record = json.loads(line)
        except ValueError:
            continue
        message = record.get("message") if isinstance(record, dict) else None
        if record.get("type") != "assistant" or not isinstance(message, dict):
            continue
        stamp = registry.parse_datetime(record.get("timestamp"))
        blocks = message.get("content") if isinstance(message.get("content"), list) else []
        text = " ".join(str(b.get("text", "")) for b in blocks if isinstance(b, dict) and b.get("type") == "text")
        work = [b for b in blocks if isinstance(b, dict) and b.get("type") == "tool_use" and not str(b.get("name", "")).endswith(NON_WORK_TOOLS)]
        tools = bool(work)
        # The text of a tools-only turn is empty: the commands and paths say what it did.
        text += " " + " ".join(json.dumps(b.get("input", ""), ensure_ascii=False)[:200] for b in work)
        if stamp is not None:
            turns.append({"ts": stamp, "role": "assistant", "text": text[:TEXT_LIMIT], "tools": tools})
    if not turns:
        return None
    return {"id": label, "turns": turns, "first": min(t["ts"] for t in turns), "last": max(t["ts"] for t in turns)}


def commits_since(since, repos=None):
    repos = COMMIT_REPOS if repos is None else repos
    out = []
    for repo in repos:
        if not (repo / ".git").exists():
            continue
        run = subprocess.run(["git", "-C", str(repo), "log", "--since=" + since.isoformat(), "--format=%H%x1f%B%x1e"],
                             capture_output=True, text=True, check=False, timeout=60)
        for chunk in run.stdout.split("\x1e"):
            if "\x1f" in chunk:
                sha, message = chunk.split("\x1f", 1)
                out.append({"sha": sha.strip(), "message": message})
    return out


def sessions_for(voices, since, until):
    """Topics sessions in the period, plus the Claude Code transcript of every request born there."""
    sessions = topic_sessions(since, until + dt.timedelta(hours=6))
    seen = set()
    for voice in voices:
        label = voice.get("session")
        if label not in seen:
            seen.add(label)
            found = claude_session(label)
            if found:
                sessions.append(found)
    return sessions


def annotate_own_session(voices, db=None):
    """Requests born in Topics carry a channel label, not the session key: the key is found again from the message
    that originated them (same second, user role, plus text similarity when there are several)."""
    db = db or registry.TOPICS_DB
    import linking
    con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
    for voice in voices:
        if voice.get("source") != "topics" or not voice.get("src"):
            continue
        stamp = voice["src"][0]["ts"].replace("Z", "")[:19]
        rows = con.execute("select session_key, content from messages where role = 'user' and timestamp >= ? and timestamp < ?",
                           (stamp, (dt.datetime.fromisoformat(stamp) + dt.timedelta(seconds=1)).isoformat())).fetchall()
        if rows:
            best = max(rows, key=lambda r: linking.coverage(voice.get("quote") or voice.get("text", ""), str(r[1] or ""))[0])
            voice["session_db"] = best[0]
    con.close()
    return voices
