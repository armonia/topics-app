#!/usr/bin/env python3
"""Agenda di oggi e domani per il widget Promemoria.

Legge i calendari configurati in agenda-sources.json (sola lettura) e scrive ~/.topics/reminders-desk/agenda.json in modo
atomico: il widget non legge mai un file a metà. Tiene una cache per account: se un calendario non risponde,
usa l'ultima lettura buona e lo segnala in "failed". Va lanciato ogni 15 minuti da un job pianificato.
"""
import json
import os
import subprocess
from datetime import date, datetime, timedelta

# The calendar CLI and the sources are configuration, not code. AGENDA_CALENDAR_CLI points at a program that answers
# `<cli> <account> calendar +agenda --days 2 --format json [--calendar <id>]`. Sources live in agenda-sources.json
# next to the output, as a list of {"tag": "P", "account": "name", "calendar": "id or null",
# "exclude_calendar": "id or null"}. With no file there is nothing to read and the agenda stays empty.
GWS = os.environ.get("AGENDA_CALENDAR_CLI", "gws-mail")
DESK = os.environ.get("REMINDERS_DESK_DIR") or os.path.expanduser("~/.topics/reminders-desk")
OUT = os.path.join(DESK, "agenda.json")
CACHE = os.path.join(DESK, "agenda.cache.json")
SOURCES = os.path.join(DESK, "agenda-sources.json")
STALE_MINUTES = 60


def parse_iso(value):
    # Python 3.9 non accetta la Z finale: la trasformo in +00:00.
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def load(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save_atomic(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, path)


def load_sources():
    rows = load(SOURCES, [])
    return [((r["account"], r.get("calendar"), r.get("exclude_calendar")), r["tag"]) for r in rows if r.get("account") and r.get("tag")]


def fetch(source):
    """Eventi di oggi e dei due giorni successivi, come li dà la CLI dei calendari. Solleva eccezione se non risponde."""
    account, cal, exclude = source
    args = [GWS, account, "calendar", "+agenda", "--days", "2", "--format", "json"] + (["--calendar", cal] if cal else [])
    out = subprocess.run(args, capture_output=True, text=True, timeout=90)
    start = out.stdout.find("{")  # il banner del keyring precede il JSON
    if out.returncode != 0 or start < 0:
        raise RuntimeError(f"calendar CLI exit {out.returncode}")
    events = json.loads(out.stdout[start:]).get("events", [])
    # Without --calendar the account also returns shared calendars: exclude_calendar keeps them for their own source.
    events = [e for e in events if cal or not exclude or e.get("calendar") != exclude]
    return [
        {"start": e.get("start") or "", "end": e.get("end") or "",
         "title": (e.get("summary") or "(senza titolo)").strip()}
        for e in events
    ]


def in_window(ev, tag, today, tomorrow, now):
    """La riga per il widget se l'evento tocca oggi o domani e non è ancora finito, altrimenti None."""
    start = ev["start"]
    if "T" not in start:  # tutto il giorno: solo date, fine esclusiva
        first = date.fromisoformat(start)
        last = date.fromisoformat(ev["end"]) if ev["end"] else first + timedelta(days=1)
        if last <= today or first > tomorrow:
            return None
        return {"acct": tag, "day": max(first, today).isoformat(), "time": "", "allDay": True, "title": ev["title"]}
    s = parse_iso(start).astimezone()
    e = parse_iso(ev["end"]).astimezone() if ev["end"] else s
    if s.date() not in (today, tomorrow) or e < now:
        return None
    return {"acct": tag, "day": s.date().isoformat(), "time": s.strftime("%H:%M"), "allDay": False, "title": ev["title"]}


def main():
    now = datetime.now().astimezone()
    today = now.date()
    tomorrow = today + timedelta(days=1)
    cache = load(CACHE, {})
    failed = []
    accounts = load_sources()
    for account, tag in accounts:
        try:
            cache[tag] = {"fetched": now.isoformat(timespec="seconds"), "events": fetch(account)}
        except Exception as e:  # un calendario guasto non ferma gli altri
            failed.append({"acct": tag, "error": type(e).__name__})
    save_atomic(CACHE, cache)

    rows, stale = [], {}
    for _, tag in accounts:
        entry = cache.get(tag)
        if not entry:
            continue
        for ev in entry["events"]:
            try:
                row = in_window(ev, tag, today, tomorrow, now)
            except (ValueError, TypeError, KeyError):  # one broken event must not block the whole agenda
                continue
            if row:
                rows.append(row)
        if (now - parse_iso(entry["fetched"])).total_seconds() > STALE_MINUTES * 60:
            stale[tag] = entry["fetched"]
    rows.sort(key=lambda r: (r["day"], not r["allDay"], r["time"], r["title"]))
    save_atomic(OUT, {"updated": now.isoformat(timespec="seconds"), "events": rows, "failed": failed, "stale": stale})


if __name__ == "__main__":
    main()
