#!/usr/bin/env python3
"""Count the Discord conversations left stalled: the last line is a message of the owner, unanswered for over 2 h.

usage: stalled-conversations.py [AT-ISO] [--hours N]
  AT      end of the window, device local time (e.g. 2026-12-03T04:30). Default: now.
  --hours length of the window before AT. Default 24.

A conversation is a (chat, thread) pair with the twin channels merged («discord» and «discord:visione»), like
owner_beat.rs reads it. Counted when its last line in the window (system lines excluded) is the owner's and is older
than 2 h at AT. Every hit is listed: bare acknowledgements and tags of other people are counted too, flagged, so the
number is the raw symptom and the flag says which ones the beat leaves alone on purpose.
Read only on channels.sqlite. chat_log keeps two days: an AT older than that measures nothing.
Exit 0 when the count of unflagged hits is 0, 1 otherwise."""
import datetime
import os
import re
import sqlite3
import sys

DB = os.path.expanduser("~/Library/Application Support/jarvis-channels/channels.sqlite")
STALE_MS = 2 * 3_600_000
ACK = {
    "ok", "okay", "okk", "oki", "perfetto", "perfetta", "perfetti", "grazie", "mille", "tante", "certo", "certamente", "sì", "si",
    "va", "bene", "benissimo", "ottimo", "ottima", "top", "fantastico", "chiaro", "capito", "ricevuto", "d'accordo", "daccordo",
    "esatto", "giusto", "yes", "thanks", "thx", "cool", "great", "nice", "good", "a", "dopo", "domani", "ciao", "buonanotte", "notte", "e",
}
# Twin of `outbox::is_service_notice` for the lines written before 12/2026, when service notices were still logged as
# who='Jarvis': a line of ours that opens with one of these is an automatic notice, not an answer.
NOTICE_PREFIXES = (
    "⏳ Mi sono fermato", "⏳ «", "⏳ Il limite dell'API è saturo", "❌ Non riesco a rispondere", "❌ Non sono riuscito a rispondere",
    "❌ Il lavoro ci sta mettendo troppo", "❌ Il filtro del modello ha rifiutato", "⏹️ Mi sono fermato a metà", "⚠️ Topics non risponde",
)
# SQL condition true for every line that is NOT an old-style notice of ours (the prefixes are literals, quotes doubled).
NOTICE_SQL = "(who <> 'Jarvis' OR (" + " AND ".join(f"substr(text, 1, {len(p)}) <> '{p.replace(chr(39), chr(39) * 2)}'" for p in NOTICE_PREFIXES) + "))"
MENTION = re.compile(r"<@!?(\d+)>")


def flag(text):
    """Same exclusions as owner_beat.rs: a bare acknowledgement, or only a tag."""
    bare = MENTION.sub(" ", text).strip()
    if not bare:
        return "tag only"
    if "?" in bare:
        return ""
    words = [w.strip("".join(c for c in w if not c.isalnum() and c != "'")).lower() for w in bare.split()]
    if len(words) <= 4 and all(not any(c.isalpha() for c in w) or w in ACK for w in words):
        return "acknowledgement"
    return ""


args = [a for a in sys.argv[1:]]
hours = 24
if "--hours" in args:
    i = args.index("--hours")
    hours = float(args[i + 1])
    del args[i : i + 2]
at = datetime.datetime.fromisoformat(args[0]) if args else datetime.datetime.now()
at_ms = int(at.timestamp() * 1000)
since = at_ms - int(hours * 3_600_000)
con = sqlite3.connect("file:" + DB + "?mode=ro", uri=True)
rows = con.execute(
    """WITH l AS (SELECT CASE WHEN instr(channel, ':') > 0 THEN substr(channel, 1, instr(channel, ':') - 1) ELSE channel END AS base,
              chat, thread, t, who, text, rowid AS rid FROM chat_log WHERE who <> 'Sistema' AND """ + NOTICE_SQL + """ AND t > ? AND t <= ?),
       r AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY base, chat, COALESCE(thread, '') ORDER BY t DESC, rid DESC) AS n FROM l)
       SELECT chat, thread, t, text FROM r WHERE n = 1 AND base = 'discord' AND who LIKE '%proprietario' AND t < ? ORDER BY t""",
    (since, at_ms, at_ms - STALE_MS),
).fetchall()


def answered_in_thread(chat, t):
    """Same exclusion as owner_beat.rs: a later line of ours in a thread of the chat answers a main-channel message."""
    return con.execute(
        """SELECT 1 FROM chat_log WHERE (channel = 'discord' OR channel LIKE 'discord:%') AND chat = ? AND COALESCE(thread, '') <> ''
           AND t >= ? AND t <= ? AND who <> 'Sistema' AND who NOT LIKE '%proprietario' AND """ + NOTICE_SQL + """ LIMIT 1""",
        (chat, t, at_ms),
    ).fetchone() is not None


rows = [r for r in rows if r[1] or not answered_in_thread(r[0], r[2])]
real = 0
for chat, thread, t, text in rows:
    f = flag(text)
    real += not f
    when = datetime.datetime.fromtimestamp(t / 1000).strftime("%d/%m %H:%M")
    print(f"{when}  {chat}/{thread or '-'}  {(f or 'STALLED'):15}  {' '.join(text.split())[:80]}")
print(f"window {datetime.datetime.fromtimestamp(since / 1000):%d/%m %H:%M} -> {at:%d/%m %H:%M}: {len(rows)} hits, {real} stalled")
sys.exit(1 if real else 0)
