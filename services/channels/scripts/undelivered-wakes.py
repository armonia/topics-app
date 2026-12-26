#!/usr/bin/env python3
"""Count the answers to a sub-agent wake that name a person and never left for the chat.

usage: undelivered-wakes.py TOPICS_DB [--since ISO-DATE]
  TOPICS_DB  the topics.db of the Topics server (read only)
  --since    first day looked at (UTC). Default: seven days ago.

An answer counts when it mentions someone (`<@id>`) and is not NO_REPLY; it is LOST when the chat had no message sent
between the answer and 10 minutes after its end, 11 hours at night, when outcomes wait for the morning. Outbox texts are
not kept, so this looks at times, not words: another message in that window hides a loss. Exit 0 when none is lost."""
import bisect
import collections
import datetime
import os
import sqlite3
import sys

CHANNELS_DB = os.path.expanduser("~/Library/Application Support/jarvis-channels/channels.sqlite")
MIN = 60_000


def main(argv):
    if not argv:
        print(__doc__)
        return 2
    since = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=7)).strftime("%Y-%m-%d")
    if "--since" in argv:
        since = argv[argv.index("--since") + 1]
    topics = sqlite3.connect(f"file:{argv[0]}?mode=ro", uri=True)
    channels = sqlite3.connect(f"file:{CHANNELS_DB}?mode=ro", uri=True)
    sent = collections.defaultdict(list)
    for chat, created in channels.execute("SELECT chat, created FROM outbox WHERE status = 'sent' ORDER BY created"):
        sent[chat].append(created)
    chat_of = dict(channels.execute("SELECT topic_id, chat FROM bg_jobs"))
    topic_of = dict(topics.execute("SELECT session_key, id FROM topics"))
    wakes = topics.execute(
        "SELECT session_key, timestamp FROM messages WHERE role = 'user' AND timestamp > ? AND content LIKE '%sub-agent%you spawned finished%' ORDER BY timestamp",
        (since,),
    ).fetchall()
    answers, lost = 0, []
    for key, at in wakes:
        chat = chat_of.get(topic_of.get(key))
        row = topics.execute(
            "SELECT content, latency_ms FROM messages WHERE session_key = ? AND role = 'assistant' AND timestamp >= ? ORDER BY timestamp LIMIT 1", (key, at)
        ).fetchone()
        if not chat or not row or "NO_REPLY" in row[0] or "<@" not in row[0]:
            continue
        answers += 1
        when = datetime.datetime.fromisoformat(at.replace("Z", "+00:00"))
        start = int(when.timestamp() * 1000)
        end = start + (row[1] or 0) + 10 * MIN
        if not 8 <= when.astimezone().hour < 22:
            end = max(end, start + 11 * 60 * MIN)
        i = bisect.bisect_left(sent[chat], start)
        if i >= len(sent[chat]) or sent[chat][i] > end:
            lost.append(f"  {when.astimezone():%d/%m %H:%M} {key} {' '.join(row[0].split())[:90]!r}")
    print(f"answers to a wake that name a person since {since}: {answers}, LOST: {len(lost)}")
    print("\n".join(lost))
    return 1 if lost else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
