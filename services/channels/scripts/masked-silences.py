#!/usr/bin/env python3
"""Count the masked silences: after a message of the owner the chat receives only automatic notices of the service
(outbox origin ripresa:/segue:/quota:/topics_muto:, or the final text of a failed turn) and the first real answer comes
after more than 20 min, or never. One episode = the owner messages closed by the same first real answer.

usage: masked-silences.py --since ISO --until ISO [--db PATH] [--replay]
  --db      sqlite file, opened read only. Default: env JARVIS_CHANNELS_DB, else the service database of this user.
  --replay  for every episode, apply the new rule of the beat (owner_beat.rs): notices are ignored, and the beat may start
            at the first instant T >= t0 + 20 min in which no turn of the same chat is held with a resume scheduled.
Exit 1 when there are episodes (with --replay: episodes not covered within 25 min), 0 otherwise."""
import argparse
import datetime
import os
import re
import sqlite3
import sys

WAIT_MS = 20 * 60_000
COVER_MS = 25 * 60_000
# Same night as `runlog::is_night_in`: from 22:00 to 08:00 device local time.
DAY_START_H, DAY_END_H = 8, 22
# `tick::owner_awake_chat`: an owner turn in the chat within the last hour lets the beat start at night too.
AWAKE_MS = 60 * 60_000
# Mirror of `policy::refused_by_provider`: with the single classifier these failures are no longer resumed, so their
# resume holds do not exist under the new rule.
REFUSED = re.compile(r"(?i)\bAPI(?: error)?:? ?4\d\d\b|billing|credit balance|sign-in|isn't set up|authentication|invalid (api )?token|oauth|context overflow|exceeds its per-request limit|prompt too large")

NOTICE = (
    "(o.origin LIKE 'ripresa:%' OR o.origin LIKE 'segue:%' OR o.origin LIKE 'quota:%' OR o.origin LIKE 'topics_muto:%' OR "
    "(o.origin LIKE 'turno:%' AND (SELECT status FROM turns x WHERE x.id = CAST(substr(o.origin, 7) AS INTEGER)) = 'failed'))"
)
WHERE = (
    "(o.channel = ?1 OR o.channel LIKE ?1 || ':%') AND o.chat = ?2 AND (COALESCE(o.thread, '') = ?3 OR ?3 = '') "
    "AND o.created > ?4 AND o.status = 'sent'"
)


def fmt(t):
    return datetime.datetime.fromtimestamp(t / 1000).strftime("%d/%m %H:%M")


def is_night(t):
    return not DAY_START_H <= datetime.datetime.fromtimestamp(t / 1000).hour < DAY_END_H


def next_day_start(t):
    """First 08:00 local time at or after t (t itself when it is already daytime)."""
    d = datetime.datetime.fromtimestamp(t / 1000)
    if not is_night(t):
        return t
    if d.hour >= DAY_END_H:
        d += datetime.timedelta(days=1)
    return int(d.replace(hour=DAY_START_H, minute=0, second=0, microsecond=0).timestamp() * 1000)


def episodes(con, since, until):
    turns = con.execute(
        """SELECT id, channel, chat, COALESCE(thread, ''), COALESCE(json_extract(meta, '$.held_since'), created), COALESCE(error, '')
           FROM turns WHERE COALESCE(json_extract(meta, '$.owner'), 0) = 1 AND key NOT LIKE 'cron:%' AND key NOT LIKE 'jarvis:%'
           AND COALESCE(json_extract(meta, '$.internal'), 0) = 0 AND COALESCE(json_extract(meta, '$.held_since'), created) BETWEEN ? AND ?
           ORDER BY 5""",
        (since, until),
    ).fetchall()
    found = {}
    for _tid, ch, chat, th, t0, err in turns:
        a = (ch.split(":")[0], chat, th, t0)
        real = con.execute(f"SELECT MIN(o.created) FROM outbox o WHERE {WHERE} AND NOT {NOTICE}", a).fetchone()[0]
        end = real or until
        n = con.execute(f"SELECT COUNT(*) FROM outbox o WHERE {WHERE} AND {NOTICE} AND o.created < ?5", a + (end,)).fetchone()[0]
        if n and end - t0 > WAIT_MS:
            e = found.setdefault((chat, th, real), {"t0": t0, "end": end, "msgs": 0, "notices": 0, "err": set(), "base": a[0]})
            e["msgs"] += 1
            e["notices"] = max(e["notices"], n)
            e["t0"] = min(e["t0"], t0)
            e["err"].add(
                "402 billing" if "402" in err else "limite saturo" if "saturo" in err else "api irraggiungibile" if "did not answer" in err else (err[:25] or "-")
            )
    return found, len(turns)


def hold_index(con):
    """Per turn id: first resume notice (outbox or log) and closing line (outbox turno:<id>), read once."""
    starts, ends = {}, {}
    for origin, created in con.execute("SELECT origin, created FROM outbox WHERE origin LIKE 'ripresa:%' OR origin LIKE 'segue:%' OR origin LIKE 'turno:%'"):
        kind, _, tid = origin.partition(":")
        if not tid.isdigit():
            continue
        target = ends if kind == "turno" else starts
        target[int(tid)] = min(created, target.get(int(tid), created))
    for t, detail in con.execute("SELECT t, detail FROM log WHERE what IN ('ripresa:in_attesa', 'segue:in_attesa')"):
        word = (detail or "").split(" ", 1)[0]
        if word.startswith("turno:") and word[6:].isdigit():
            starts[int(word[6:])] = min(t, starts.get(int(word[6:]), t))
    return starts, ends


def held_intervals(con, index, base, chat, thread):
    """(start, end) of every turn of the chat held with a resume scheduled; end None when nothing closes it."""
    starts, ends = index
    out = []
    ids = con.execute(
        # a resumed turn gets a new `created`: its birth is `held_since`
        """SELECT id, COALESCE(json_extract(meta, '$.held_since'), created) FROM turns WHERE (channel = ?1 OR channel LIKE ?1 || ':%')
           AND chat = ?2 AND COALESCE(thread, '') = ?3 ORDER BY id""",
        (base, chat, thread),
    ).fetchall()
    errors = dict(con.execute("SELECT id, COALESCE(error, '') FROM turns WHERE id IN (%s)" % ",".join(str(i) for i, _ in ids) or "0").fetchall()) if ids else {}
    for tid, _created in ids:
        if tid not in starts or REFUSED.search(errors.get(tid, "")):
            continue
        start = starts[tid]
        # no final line: the hold ends when the next turn of the chat is born
        end = ends.get(tid) or next((c for i, c in ids if i > tid and c > start), None)
        out.append((start, end))
    return out


def owner_turns(con, base, chat):
    """Creation times of the owner turns of the chat, for the night exception (`owner_awake_chat` looks at the chat, any thread)."""
    return [r[0] for r in con.execute(
        """SELECT created FROM turns WHERE (channel = ?1 OR channel LIKE ?1 || ':%') AND chat = ?2
           AND COALESCE(json_extract(meta, '$.owner'), 0) = 1 AND COALESCE(json_extract(meta, '$.internal'), 0) = 0""",
        (base, chat),
    )]


def awake(t, owner):
    return any(t - AWAKE_MS < c <= t for c in owner)


def beat_time(t0, held, owner):
    """First instant >= t0 + 20 min outside every held interval and in daytime (or with the owner awake in the chat);
    None when a hold never closes."""
    t = t0 + WAIT_MS
    while True:
        moved = False
        for start, end in held:
            if start <= t and (end is None or t < end):
                if end is None:
                    return None
                t, moved = end, True
        d = t if awake(t, owner) else next_day_start(t)
        if d != t:
            t, moved = d, True
        if not moved:
            return t


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--since", required=True)
    ap.add_argument("--until", required=True)
    ap.add_argument("--db", default=os.environ.get("JARVIS_CHANNELS_DB") or os.path.expanduser("~/Library/Application Support/jarvis-channels/channels.sqlite"))
    ap.add_argument("--replay", action="store_true")
    args = ap.parse_args()
    since, until = (int(datetime.datetime.fromisoformat(a).timestamp() * 1000) for a in (args.since, args.until))
    con = sqlite3.connect("file:" + args.db + "?mode=ro", uri=True)
    found, n_turns = episodes(con, since, until)
    if args.replay:
        print("Rigioco: avvisi ignorati, attesa 20 min, niente battito mentre un turno della chat è trattenuto con ripresa (salvo i rifiuti del provider, che ora non si riprendono), notte 22-8 salvo proprietario sveglio nella chat nell'ultima ora.")
    early = late = never = 0
    index = hold_index(con) if args.replay else None
    for (chat, th, real), e in sorted(found.items(), key=lambda kv: kv[1]["t0"]):
        line = " ".join(
            [fmt(e["t0"]), "->", fmt(e["end"]) if real else "mai", f"{(e['end'] - e['t0']) / 60000:.0f} min", f"{chat}/{th or '-'}",
             f"msg proprietario {e['msgs']}", f"avvisi {e['notices']}", "/".join(sorted(e["err"]))]
        )
        if args.replay:
            t = beat_time(e["t0"], held_intervals(con, index, e["base"], chat, th), owner_turns(con, e["base"], chat))
            if t is None:
                never += 1
                line += "  | battito nuovo: mai (turno trattenuto senza chiusura) -> non coperto"
            else:
                mins = (t - e["t0"]) / 60000
                if t - e["t0"] <= COVER_MS:
                    early += 1
                    verdict = "coperto"
                else:
                    late += 1
                    verdict = "coperto tardi"
                line += f"  | battito nuovo a {fmt(t)} ({mins:.0f} min dal messaggio) -> {verdict}"
        print(line)
    print(f"EPISODI {len(found)}, minuti {sum((e['end'] - e['t0']) / 60000 for e in found.values()):.0f}, su {n_turns} turni del proprietario ({args.since} -> {args.until})")
    if args.replay:
        print(f"RIEPILOGO: EPISODI {len(found)}, coperti entro 25 min {early}, coperti più tardi {late}, non coperti {never}")
        return 1 if late + never else 0
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main())
