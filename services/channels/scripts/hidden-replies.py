#!/usr/bin/env python3
"""Count the answers the owner could not see: he wrote in a server's main channel and the reply went to an older thread.

usage: hidden-replies.py [AT-ISO] [--hours N]
  AT      end of the window, device local time (e.g. 2026-12-06T04:30). Default: now.
  --hours length of the window before AT. Default 48 (chat_log keeps about two days).

For every owner message in a Discord main channel (no thread) the first Jarvis line of the same chat within 10 min is
its reply. It is HIDDEN when it went to a thread that already had lines before the owner message: nothing shows under
his question and the thread does not notify (card 5e7af567, 05/12: the same question asked three times in 21 min).
Also listed: REPEATS, the same owner text written again in the same chat 1-60 min later, the symptom he sees.
Read only on channels.sqlite. Exit 0 when both counts are 0, 1 otherwise."""
import datetime
import os
import sqlite3
import sys

DB = os.path.expanduser("~/Library/Application Support/jarvis-channels/channels.sqlite")
REPLY_MS = 10 * 60_000
REPEAT_MS = 60 * 60_000
# the twin bot accounts log the same message twice a few seconds apart: that is not the owner writing again
TWIN_MS = 60_000


def local(ms):
    return datetime.datetime.fromtimestamp(ms / 1000).strftime("%d/%m %H:%M")


def main(argv):
    hours, at = 48, datetime.datetime.now()
    args = list(argv)
    if "--hours" in args:
        i = args.index("--hours")
        hours = float(args[i + 1])
        del args[i : i + 2]
    if args:
        at = datetime.datetime.fromisoformat(args[0])
    end = int(at.timestamp() * 1000)
    start = end - int(hours * 3_600_000)
    c = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
    owner = "who LIKE '%proprietario%'"
    rows = c.execute(
        f"SELECT chat, t, text FROM chat_log WHERE channel LIKE 'discord%' AND (thread IS NULL OR thread = '') AND {owner} AND t BETWEEN ? AND ? ORDER BY t",
        (start, end),
    ).fetchall()
    hidden = []
    for chat, t, text in rows:
        r = c.execute(
            "SELECT thread FROM chat_log WHERE channel LIKE 'discord%' AND chat = ? AND who = 'Jarvis' AND t > ? AND t < ? ORDER BY t LIMIT 1",
            (chat, t, t + REPLY_MS),
        ).fetchone()
        if not r or not r[0]:
            continue
        older = c.execute("SELECT EXISTS (SELECT 1 FROM chat_log WHERE chat = ? AND thread = ? AND t < ?)", (chat, r[0], t)).fetchone()[0]
        if older:
            hidden.append((chat, t, text))
    repeats = []
    all_owner = c.execute(
        f"SELECT chat, t, text FROM chat_log WHERE channel LIKE 'discord%' AND {owner} AND t BETWEEN ? AND ? ORDER BY t", (start, end)
    ).fetchall()
    for i, (chat, t, text) in enumerate(all_owner):
        words = text.strip().lower()
        if len(words) < 8:
            continue
        if any(ch == chat and TWIN_MS <= t - tt <= REPEAT_MS and tx.strip().lower() == words for ch, tt, tx in all_owner[:i]):
            repeats.append((chat, t, text))
    print(f"window {local(start)} - {local(end)}: {len(rows)} owner messages in main channels")
    print(f"HIDDEN replies: {len(hidden)}")
    for chat, t, text in hidden:
        print(f"  {local(t)} {chat} {text[:60]!r}")
    print(f"REPEATED questions: {len(repeats)}")
    for chat, t, text in repeats:
        print(f"  {local(t)} {chat} {text[:60]!r}")
    return 0 if not hidden and not repeats else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
