#!/usr/bin/env python3
"""Affidabilità di jarvis-channels, letta dal database in sola lettura.

Per gli ultimi N giorni, per canale e per proprietario/ospiti: messaggi chiusi senza nessun invio, tempo alla prima
risposta, turni che hanno tenuto ferma la chat oltre 15 minuti, turni falliti, invii falliti.
`--thresholds` esce 1 se: risposta mancante al proprietario > 2%, p90 della prima risposta al proprietario > 10 min,
un turno di chat che per oltre 30 min non manda nessun messaggio alla persona (ultime 24 h), e sulla consegna delle ultime 24 h: un messaggio perso in uscita,
un messaggio WhatsApp senza ricevuta di consegna dopo un'ora, eventi Discord arrivati più volte (sessioni del gateway
rimaste vive: 20 messaggi o più), una conversazione ferma sull'ultimo messaggio del proprietario (non una presa d'atto),
una promessa aperta senza seguito, un lavoro annunciato e non registrato.

Con `--thresholds --board URL --board-project ID` (o TOPICS_URL e TOPICS_BOARD_PROJECT) ogni voce rossa diventa una card in
revisione sulla board di Topics, cioè una voce del «Ti aspetta», una per problema; quando la voce torna verde la card si chiude.

Uso: reliability.py [--days 7] [--list-days 3] [--thresholds] [--db PATH] [--config PATH] [--board URL --board-project ID]
"""
import argparse
import json
import os
import re
import shlex
import sqlite3
import sys
import tempfile
import time
from collections import defaultdict
from urllib.parse import quote
from urllib.request import Request, urlopen

APP = os.path.expanduser("~/Library/Application Support/jarvis-channels")
MIN = 60_000
# le righe che contano come risposta del turno (attesa e avanzamento non hanno l'id del turno, quindi restano fuori da sole)
REPLY_PREFIXES = ("turno", "invio", "manda")
TURN_REF = re.compile(r"^turno:(\d+)(?=$|[\s:])")
# righe del registro scritte quando il turno si chiude: la fine del turno è la più tarda (gli `invio:<id>` possono partire
# ore dopo, da un lavoro staccato che eredita l'id del turno, e non dicono quando la chat si è liberata)
CLOSE_MARKS = ("testo_finale_privato", "ospite_senza_risposta", "risposta_in_streaming", "bg_staccato",
               "bg_staccato_non_letto", "bg_non_letto", "risposta_a_voce", "voce_non_riuscita", "invito_privato",
               "ripresa_fallita", "scaduto_dopo_invio", "quota:in_attesa", "quota:lasciato", "richiesta_a_jarvis",
               "richiesta_al_proprietario", "richiesta_senza_novita")
LATE_MARKS = ("bg_non_letto", "bg_staccato_non_letto")


def connect(path):
    # mode=ro: nessuna scrittura, nemmeno sul WAL
    return sqlite3.connect(f"file:{quote(path)}?mode=ro", uri=True)


def pct(xs, p):
    if not xs:
        return None
    xs = sorted(xs)
    k = (len(xs) - 1) * p
    lo, hi = int(k), min(int(k) + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (k - lo)


def fmt_min(ms):
    if ms is None:
        return "-"
    s = ms / 1000
    if s < 90:
        return f"{s:.0f}s"
    if s < 5400:
        return f"{s / 60:.1f}m"
    return f"{s / 3600:.1f}h"


def ts(ms):
    return time.strftime("%d/%m %H:%M", time.localtime(ms / 1000))


def load(db_path, cfg_path):
    db = connect(db_path)
    db.row_factory = sqlite3.Row
    owner_discord = None
    try:
        owner_discord = json.load(open(cfg_path))["rules"]["dm"]["discord"][0]
    except (OSError, KeyError, IndexError, ValueError):
        pass

    turns = {}
    for r in db.execute("SELECT id, key, channel, chat, thread, chat_type, status, created, meta, error FROM turns"):
        try:
            meta = json.loads(r["meta"]) if r["meta"] else {}
        except ValueError:
            meta = {}
        turns[r["id"]] = dict(r) | {"meta": meta}

    seen = {}
    for msg_id, t in db.execute("SELECT msg_id, MIN(t) FROM seen GROUP BY msg_id"):
        seen[msg_id] = t

    out = defaultdict(list)  # id del turno -> righe outbox
    outbox_failed = []
    conversation_sends = defaultdict(list)  # (chat, thread) -> when a message reached the person, whatever sent it
    orphans = []  # `manda:` senza id (JARVIS_TURN_ID assente): si attribuiscono dopo, per chat e ora
    for r in db.execute("SELECT id, channel, chat, thread, origin, status, created, sent_at, error FROM outbox"):
        r = dict(r)
        # sent_at esiste dal 05/11 sera: prima vale l'ora di accodamento (per difetto)
        r["at"] = r["sent_at"] or r["created"]
        # revocate a mano dopo il riavvio del 10/11 ma rimaste nella chat: sono risposte partite
        r["delivered"] = r["status"] == "sent" or (r["status"] == "revocato" and "già nella chat" in (r["error"] or ""))
        if r["status"] in ("failed", "cancelled"):
            outbox_failed.append(r)
        if r["delivered"] and r["origin"] != "revoca":
            conversation_sends[(r["chat"], r["thread"] or "")].append(r["at"])
        kind, _, rest = r["origin"].partition(":")
        if kind in REPLY_PREFIXES + ("conferma",):
            tid = rest.split(":")[0]
            if tid.isdigit():
                out[int(tid)].append(r | {"kind": kind})
            elif kind == "manda" and not tid:
                orphans.append(r | {"kind": kind})

    logs = defaultdict(list)  # id del turno -> (t, what, detail)
    key_logs = defaultdict(list)  # chiave -> (t, what): attese dette e stop del proprietario
    for t, what, detail in db.execute("SELECT t, what, detail FROM log WHERE detail LIKE 'turno:%' OR what IN ('attesa_detta', 'fermato_dal_proprietario')"):
        detail = detail or ""
        m = TURN_REF.match(detail)
        if m:
            logs[int(m.group(1))].append((t, what, detail))
        elif what in ("attesa_detta", "fermato_dal_proprietario"):
            key_logs[detail].append((t, what))
    return turns, seen, out, outbox_failed, logs, key_logs, owner_discord, orphans, conversation_sends


def classify(t, owner_discord):
    """(tipo, ruolo): tipo è messaggio/cron/per_jarvis/interno; ruolo proprietario/ospiti/sconosciuto."""
    key, meta = t["key"], t["meta"]
    if key.startswith("cron:") or t["chat_type"] == "cron" or t["channel"] == "-":
        return "cron", "-"
    if key.startswith("jarvis:"):
        return "per_jarvis", "-"
    if meta.get("internal") or not key.startswith(t["channel"].split(":")[0] + ":"):
        return "interno", "-"
    if meta.get("owner") or (owner_discord and t["channel"].startswith("discord") and meta.get("sender_id") == owner_discord):
        return "messaggio", "proprietario"
    if meta:
        return "messaggio", "ospiti"
    return "messaggio", "sconosciuto"


def analyse(args):
    now = int(time.time() * 1000)
    since = now - args.days * 86_400_000
    turns, seen, out, outbox_failed, logs, key_logs, owner_discord, orphans, conversation_sends = load(args.db, args.config)

    for t in turns.values():
        t["kind"], t["role"] = classify(t, owner_discord)
        # created riparte da adesso a ogni ripresa (riavvio, quota): l'arrivo vero è il primo fra created, held_since e
        # la prima volta che il canale ha visto il messaggio
        cands = [t["created"]]
        if t["meta"].get("held_since"):
            cands.append(t["meta"]["held_since"])
        mid = t["meta"].get("msg_id")
        if mid and mid in seen:
            cands.append(seen[mid])
        t["arrival"] = min(cands)
        t["target"] = None
        if t["status"] == "unito" and (t["error"] or "").startswith("turno:"):
            tid = t["error"].split(":")[1]
            t["target"] = int(tid) if tid.isdigit() else None

    # un messaggio entrato nel turno che lavorava (steer «preso», «steer:<id>:preso») ha la risposta di quel turno: l'ultimo
    # turno non unito della stessa chiave prima di lui. Senza, contava come «senza risposta» (17/11-01/12: 69 degli 89)
    by_key = defaultdict(list)
    for t in turns.values():
        if t["status"] != "unito":
            by_key[t["key"]].append(t["id"])
    for ids in by_key.values():
        ids.sort()
    for t in turns.values():
        err = t["error"] or ""
        if t["status"] == "unito" and err.startswith("steer:") and err.endswith(":preso"):
            before = [i for i in by_key.get(t["key"], []) if i < t["id"]]
            t["target"] = before[-1] if before else None

    def sent_times(tid, after=None):
        """Ore degli invii partiti per il turno; le risposte in streaming di prima della riga in coda (fino al 05/11)
        lasciano solo `risposta_in_streaming` nel registro."""
        xs = [r["at"] for r in out.get(tid, []) if r["kind"] in REPLY_PREFIXES and r["delivered"]]
        xs += [x for x, what, _ in logs.get(tid, []) if what == "risposta_in_streaming"]
        # answered by the turn its message had joined, under that turn's id: the line ends with the time of that send
        xs += [int(d.rsplit(" ", 1)[1]) for _, what, d in logs.get(tid, []) if what == "risposta_dal_turno_in_volo"]
        if after is not None:
            xs = [x for x in xs if x >= after]
        return xs

    def sent_kinds(tid):
        return {r["kind"] for r in out.get(tid, []) if r["kind"] in REPLY_PREFIXES and r["delivered"]}

    def answer_of(t):
        """(primo invio, turno che ha risposto) oppure (None, turno che doveva rispondere)."""
        owner_id = t["target"] if t["status"] == "unito" and t["target"] in turns else t["id"]
        xs = sent_times(owner_id, after=t["arrival"] if owner_id != t["id"] else None)
        return (min(xs) if xs else None), owner_id

    def why_silent(tid, depth=0):
        t = turns[tid]
        if t["status"] == "unito" and t["target"] in turns and depth == 0:
            return f"unito a {t['target']}: " + why_silent(t["target"], 1)
        if t["status"] == "failed":
            return "turno fallito: " + (t["error"] or "")[:90].replace("\n", " ")
        if t["status"] == "quota":
            return "senza quota Claude: " + (t["error"] or "")[:60].replace("\n", " ")
        start, end = t["arrival"], end_of(tid)[0] or now
        if any(start <= x <= end + MIN for x, what in key_logs.get(t["key"], []) if what == "fermato_dal_proprietario"):
            return "fermato dal proprietario (stop)"
        whats = [what for _, what, _ in logs.get(tid, [])]
        rows = out.get(tid, [])
        took = f"dopo {fmt_min(end - start)} di lavoro"
        shown = ", avanzamento mostrato e poi tolto" if "avanzamento" in whats else ""
        for w in whats:
            if w.startswith("annullato:"):
                return f"{w}: finale NO_REPLY senza nessun invio, {took}{shown}"
        if "testo_finale_privato" in whats:
            return "testo finale rimasto privato, nessun invio"
        if "ospite_senza_risposta" in whats:
            return "ospite_senza_risposta (finale non consegnato)"
        if "avanzamento" in whats and not rows:
            return "solo messaggio di avanzamento, nessuna risposta finale registrata"
        if any(r["status"] == "revocato" for r in rows):
            return "solo streaming, poi revocato"
        if any(r["status"] in ("failed", "cancelled") for r in rows):
            return "invio fallito in coda"
        if t["error"]:
            return "errore: " + t["error"][:80]
        return "nessuna traccia nel log"

    # Fine stimata di ogni turno: l'ultima cosa che ha lasciato (invii, righe del log, attese dette mentre lavorava);
    # se non ha lasciato niente, il turno dopo nella stessa chiave fa da tetto (parte solo a chat libera).
    by_key = defaultdict(list)
    for t in turns.values():
        by_key[t["key"]].append(t)
    for ts_ in by_key.values():
        ts_.sort(key=lambda x: x["id"])
    waits_by_key = {k: sorted(x for x, w in v if w == "attesa_detta") for k, v in key_logs.items()}

    end_cache = {}

    def evidence(tid):
        xs = []
        for r in out.get(tid, []):
            xs += [x for x in (r["created"], r["sent_at"]) if x]
        # Background launches can be registered long after the chat turn closes.
        xs += [x for x, what, _ in logs.get(tid, []) if what != "bg_registrati"]
        return xs

    def close_of(tid):
        t = turns[tid]
        marks = [(x, what) for x, what, _ in logs.get(tid, []) if what in CLOSE_MARKS or what.startswith("annullato:")]
        # a later round writes a failed read of the launches under the same turn id, hours after the chat was freed:
        # it dates the close only when the turn left no other mark
        xs = [x for x, what in marks if what not in LATE_MARKS] or [x for x, _ in marks]
        xs += [r["created"] for r in out.get(tid, []) if r["kind"] == "turno"]
        nxt = next((x for x in by_key[t["key"]] if x["id"] > tid and x["status"] != "unito"), None)
        lim = nxt["arrival"] if nxt else now
        xs += [x for x, what in key_logs.get(t["key"], []) if what == "fermato_dal_proprietario" and t["arrival"] <= x <= lim]
        return max(xs) if xs else None

    def end_of(tid):
        """(fine, esatta?) ; per i pending la fine è adesso."""
        if tid in end_cache:
            return end_cache[tid]
        t = turns[tid]
        close = close_of(tid)
        if t["status"] in ("pending", "held"):
            res = (now, True)
        elif close:
            res = (close, True)
        else:
            ev = evidence(tid)
            seq = [x for x in by_key[t["key"]] if x["status"] != "unito"]
            nxt = next((x for x in seq if x["id"] > tid), None)
            # attese dette su questa chiave dopo l'arrivo e prima del turno successivo: la chat era ferma su questo
            lim = nxt["arrival"] if nxt else now
            ev += [x for x in waits_by_key.get(t["key"], []) if t["arrival"] <= x < lim]
            if ev and nxt and evidence(nxt["id"]):
                res = (min(max(ev), min(evidence(nxt["id"]))), False)
            elif ev:
                res = (max(ev), False)
            elif nxt:
                n_ev = evidence(nxt["id"])
                res = ((min(n_ev) if n_ev else None), False)
            else:
                res = (None, False)
        end_cache[tid] = res
        return res

    # `manda:` senza id: al turno aperto in quella chat quando la riga è nata; a pari merito quello dello stesso thread,
    # poi il più recente (un thread aperto dal messaggio stesso ha un id nuovo: il turno risponde nel thread nuovo)
    by_chat = defaultdict(list)
    for t in turns.values():
        if t["kind"] in ("messaggio", "per_jarvis", "interno") and t["status"] != "unito":
            by_chat[(t["channel"], t["chat"])].append(t)
    attributed = 0
    for r in orphans:
        cands = []
        for t in by_chat.get((r["channel"], r["chat"]), []):
            end = end_of(t["id"])[0]
            if end and t["arrival"] <= r["created"] <= end + 5_000:
                cands.append(t)
        if cands:
            out[max(cands, key=lambda t: ((t["thread"] or "") == (r["thread"] or ""), t["arrival"]))["id"]].append(r)
            attributed += 1

    window = [t for t in turns.values() if t["arrival"] >= since]
    orphans_since = [r for r in orphans if r["created"] >= since]

    def longest_silence(t, end):
        """The longest stretch of the turn, from arrival to end, in which the person received nothing."""
        sends = conversation_sends.get((t["chat"], t["thread"] or ""), []) + sent_times(t["id"])
        marks = [t["arrival"], *sorted(x for x in sends if t["arrival"] < x < end), end]
        return max(b - a for a, b in zip(marks, marks[1:]))

    # ---- 1-2: senza risposta e prima risposta, per canale e ruolo
    groups = defaultdict(lambda: {"chiusi": 0, "senza": [], "lat": [], "aperti": 0})
    for t in window:
        if t["kind"] != "messaggio":
            continue
        g = groups[(t["channel"], t["role"])]
        if t["status"] in ("pending", "held"):
            g["aperti"] += 1
            continue
        if t["status"] == "unito" and t["target"] in turns and turns[t["target"]]["status"] in ("pending", "held"):
            g["aperti"] += 1
            continue
        g["chiusi"] += 1
        first, _ = answer_of(t)
        if first is None:
            g["senza"].append(t)
        else:
            g["lat"].append(max(0, first - t["arrival"]))

    print(f"jarvis-channels, ultimi {args.days} giorni (dal {ts(since)} al {ts(now)}), messaggi di persone")
    print(f"{'canale':<16}{'chi':<14}{'chiusi':>7}{'senza risp.':>13}{'%':>7}{'mediana':>9}{'p90':>8}{'max':>8}{'aperti':>8}")
    tot = defaultdict(lambda: {"chiusi": 0, "senza": [], "lat": [], "aperti": 0})
    for (ch, role), g in sorted(groups.items()):
        for k in ("chiusi", "aperti"):
            tot[role][k] += g[k]
        tot[role]["senza"] += g["senza"]
        tot[role]["lat"] += g["lat"]
    rows = sorted(groups.items()) + [(("TOTALE", r), g) for r, g in sorted(tot.items())]
    for (ch, role), g in rows:
        n, s = g["chiusi"], len(g["senza"])
        p = f"{100 * s / n:.1f}" if n else "-"
        print(f"{ch:<16}{role:<14}{n:>7}{s:>13}{p:>7}{fmt_min(pct(g['lat'], .5)):>9}{fmt_min(pct(g['lat'], .9)):>8}{fmt_min(max(g['lat']) if g['lat'] else None):>8}{g['aperti']:>8}")
    print("  prima risposta = primo invio partito (turno/invio/manda, sent) dall'arrivo del messaggio; streaming revocato,")
    print("  attesa e avanzamento esclusi; un messaggio unito conta la risposta del turno in cui è confluito.")
    print("  prima del 05/11 21:30 la coda non scriveva sent_at: per quelle righe vale l'ora di accodamento.")
    print(f"  righe `manda:` senza id nel periodo: {len(orphans_since)}, di cui {sum(1 for r in orphans_since if any(r is x for v in out.values() for x in v))}"
          " attribuite al turno aperto nella stessa chat in quel momento.")

    # ---- elenco del proprietario senza risposta
    lim = now - args.list_days * 86_400_000
    silent = sorted((t for t in tot["proprietario"]["senza"] if t["arrival"] >= lim), key=lambda t: t["id"])
    print(f"\nProprietario senza risposta, ultimi {args.list_days} giorni: {len(silent)}")
    for t in silent:
        title = t["meta"].get("chat_title") or t["chat_type"]
        print(f"  {t['id']}  {ts(t['arrival'])}  {t['channel']:<15} {t['chat']}{'/' + t['thread'] if t['thread'] else ''} ({title})  stato {t['status']}  → {why_silent(t['id'])}")

    # ---- 3: turni che hanno tenuto ferma la chat
    long_ = []
    for t in window:
        if t["status"] == "unito":
            continue
        end, exact = end_of(t["id"])
        if end is None:
            continue
        held = end - t["arrival"]
        if held > 15 * MIN:
            behind = [x for x in by_key[t["key"]] if x["id"] != t["id"] and t["arrival"] < x["arrival"] < end]
            long_.append((t, held, exact, end, len(behind)))
    long_.sort(key=lambda x: -x[1])
    chat_long = [x for x in long_ if x[0]["kind"] == "messaggio"]
    other_long = [x for x in long_ if x[0]["kind"] != "messaggio"]
    print(f"\nTurni di chat aperti oltre 15 min (pending dall'arrivo alla fine stimata): {len(chat_long)}"
          f"  | oltre 30 min: {sum(1 for x in chat_long if x[1] > 30 * MIN)}"
          f"  | cron/PER JARVIS/interni oltre 15 min: {len(other_long)}")
    for t, held, exact, end, behind in chat_long[: args.max_rows]:
        state = "ancora pending" if t["status"] in ("pending", "held") else ("" if exact else "fine ≤ (dal turno dopo)")
        if any(w.startswith("quota:") for _, w, _ in logs.get(t["id"], [])):
            state = (state + " fermo per quota Claude").strip()
        print(f"  {t['id']}  {ts(t['arrival'])}  {t['channel']:<15} {t['role']:<12} {fmt_min(held):>6}  {behind} msg in coda dietro  {t['meta'].get('chat_title') or t['chat']}  {state}")
    if len(chat_long) > args.max_rows:
        print(f"  … altri {len(chat_long) - args.max_rows}")

    # ---- 4: turni falliti
    print("\nTurni con errore (esclusi gli uniti), per canale e chi:")
    fails = defaultdict(lambda: defaultdict(int))
    for t in window:
        if not t["error"] or t["status"] == "unito":
            continue
        k = (t["channel"], t["role"] if t["kind"] == "messaggio" else t["kind"])
        kinds = sent_kinds(t["id"])
        # il turno: di un turno fallito è di solito l'avviso «❌ Non riesco…»; invio/manda sono contenuto vero
        nxt = next((x for x in by_key[t["key"]] if x["id"] > t["id"] and x["status"] == "done" and sent_times(x["id"])), None)
        f = fails[k]
        f["totale"] += 1
        f[f"stato {t['status']}"] += 1
        if kinds & {"invio", "manda"}:
            f["con contenuto inviato"] += 1
        elif kinds:
            f["solo avviso di guasto"] += 1
        else:
            f["niente inviato"] += 1
        if nxt and t["kind"] == "messaggio":
            f["risposta da un turno dopo"] += 1
    if not fails:
        print("  nessuno")
    for k, f in sorted(fails.items()):
        print(f"  {k[0]:<16}{k[1]:<14}" + ", ".join(f"{n} {v}" for n, v in sorted(f.items(), key=lambda x: x[0] != "totale")))

    # ---- 5: invii falliti
    of = [r for r in outbox_failed if r["created"] >= since]
    print(f"\nInvii falliti o annullati in coda: {len(of)}")
    for r in of:
        print(f"  outbox {r['id']}  {ts(r['created'])}  {r['channel']} {r['chat']}  {r['origin']}  {r['status']}  {(r['error'] or '')[:90]}")

    # ---- soglie
    o = tot["proprietario"]
    miss = len(o["senza"]) / o["chiusi"] if o["chiusi"] else 0
    p90 = pct(o["lat"], .9) or 0
    day = now - 86_400_000
    # a long turn that keeps writing is working, not stuck: what counts is how long the person heard nothing
    recent = [x for x in chat_long if x[3] >= day and longest_silence(x[0], x[3]) > 30 * MIN]
    bad = []
    if miss > 0.02:
        bad.append(("risposta_mancante", f"risposta mancante al proprietario {100 * miss:.1f}% > 2%"))
    if p90 > 10 * MIN:
        bad.append(("p90_prima_risposta", f"p90 prima risposta al proprietario {fmt_min(p90)} > 10m"))
    if recent:
        bad.append(("turno_fermo", f"{len(recent)} turni di chat senza un messaggio alla persona per oltre 30 min nelle ultime 24 h ({', '.join(str(x[0]['id']) for x in recent[:8])})"))
    for label, ids in delivery_last_day(args.db, now):
        refs = f" ({', '.join(map(str, ids[:8]))})" if ids else ""
        print(f"{label}: {len(ids)}{refs}")
        if label.startswith("eventi Discord") and len(ids) >= 20 or not label.startswith("eventi Discord") and ids:
            bad.append((slug(label), f"{len(ids)} {label}{refs}"))
    print("\nSoglie: " + ("ROSSO: " + "; ".join(t for _, t in bad) if bad else "verde"))
    if args.only:
        # a check run by whoever reviews the card: it never writes on the board
        return 1 if args.only in dict(bad) else 0
    if args.thresholds and args.board:
        try:
            api = board_api(args.board, os.environ.get("TOPICS_TOKEN"))
            for line in sync_board(bad, args.board_project, args.board_state, api):
                print(line)
        except (OSError, ValueError) as error:
            print(f"Sincronizzazione con «Ti aspetta» fallita: {error}", file=sys.stderr)
            return 2
    return 1 if (args.thresholds and bad) else 0


def slug(label):
    """Chiave stabile di una voce di consegna: le etichette in codice (`senza_risposta`) restano, le frasi diventano uno slug."""
    return label if re.fullmatch(r"[a-z_]+", label) else re.sub(r"[^a-z0-9]+", "_", label.lower()).strip("_")[:48]


BOARD_FINGERPRINT = "channel-reliability:"
BOARD_TITLES = {
    "risposta_mancante": "Canali: troppi messaggi del proprietario senza risposta",
    "p90_prima_risposta": "Canali: la prima risposta al proprietario è lenta",
    "turno_fermo": "Canali: una chat è rimasta senza messaggi per oltre 30 minuti",
    "senza_risposta": "Canali: una conversazione è ferma sull'ultimo messaggio del proprietario",
    "promessa_senza_seguito": "Canali: una promessa fatta in chat non ha avuto seguito",
    "lavoro_non_seguito": "Canali: un lavoro annunciato in chat non è stato seguito",
}


def board_bar(key):
    """The bar of an alarm card: a read-only command that looks at that entry alone, runnable from any folder."""
    return f"python3 -I {shlex.quote(os.path.abspath(__file__))} --thresholds --only {key}"


def board_api(base, token):
    def call(method, path, body=None):
        headers = {"Content-Type": "application/json", "X-Topics-Agent": "channel-reliability"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        req = Request(base.rstrip("/") + path, method=method, headers=headers,
                      data=json.dumps(body).encode() if body is not None else None)
        with urlopen(req, timeout=20) as r:
            result = json.loads(r.read())
        if not isinstance(result, dict):
            raise ValueError("Topics ha restituito una risposta non valida.")
        return result
    return call


def sync_board(bad, project, state_path, api):
    """Track a card for each active threshold until it turns green, keeping its question on the current text."""
    try:
        with open(state_path, encoding="utf-8") as f:
            state = json.load(f)
    except FileNotFoundError:
        state = {}
    except (OSError, ValueError):
        state = None
    # an entry is {"id", "text", "since"}; older state files hold the card ID alone
    if isinstance(state, dict):
        state = {k: {"id": v} if isinstance(v, str) else v for k, v in state.items()}
    rebuild = not isinstance(state, dict) or not all(
        isinstance(e, dict) and isinstance(e.get("id"), str) and e["id"] for e in state.values())
    if rebuild:
        state = {}
    lines, red = [], dict(bad)
    base_path = f"/api/boards/{quote(project, safe='')}/tasks"
    since = time.strftime("%Y-%m-%d %H:%M %z")
    for key, text in red.items():
        entry = state.get(key)
        if entry:
            if entry.get("text") != text:
                start = entry.get("since")
                api("PATCH", f"{base_path}/{quote(entry['id'], safe='')}", {
                    "human_ask": f"{text}. Rosso dal {start}." if start else f"{text}. Aggiornato il {since}.",
                    "human_ask_class": "decision"})
                entry["text"] = text
                save_board_state(state_path, state)
                lines.append(f"voce aggiornata: {key} -> {entry['id']}")
            continue
        ask = f"{text}. Rosso dal {since}."
        card = api("POST", base_path, {
            "text": BOARD_TITLES.get(key, f"Canali: {text}")[:200],
            "description": f"{ask} Si chiude da sola quando la soglia torna verde.",
            "status": "review", "fingerprint": BOARD_FINGERPRINT + key, "createdBy": "cron:channel-reliability",
            "human_ask": ask, "human_ask_class": "decision",
            "bar": board_bar(key),
        })
        tid = card.get("id")
        if not isinstance(tid, str) or not tid:
            raise ValueError("Topics non ha restituito l'ID della card.")
        # A recurring card reopens in Todo. Restore the question that makes it visible in Ti aspetta.
        if card.get("status") != "review":
            api("PATCH", f"{base_path}/{quote(tid, safe='')}",
                {"status": "review", "human_ask": ask, "human_ask_class": "decision"})
        elif card.get("humanAsk") and not card["humanAsk"].startswith(f"{text}. "):
            # an open card found again after the state file was lost still asks the old text
            api("PATCH", f"{base_path}/{quote(tid, safe='')}", {"human_ask": ask, "human_ask_class": "decision"})
        state[key] = {"id": tid, "text": text, "since": since}
        save_board_state(state_path, state)
        lines.append(f"voce nel «Ti aspetta»: {key} -> {tid}")
    for key in state.keys() - red.keys():
        api("PATCH", f"{base_path}/{quote(state[key]['id'], safe='')}", {"status": "done"})
        del state[key]
        save_board_state(state_path, state)
        lines.append(f"voce chiusa (verde): {key}")
    if rebuild and not red:
        save_board_state(state_path, state)
    return lines


def save_board_state(path, state):
    with tempfile.NamedTemporaryFile(mode="w", dir=os.path.dirname(os.path.abspath(path)), delete=False) as temp:
        try:
            json.dump(state, temp)
            temp.close()
            os.replace(temp.name, path)
        finally:
            if os.path.exists(temp.name):
                os.unlink(temp.name)


def delivery_last_day(db_path, now):
    """La consegna delle ultime 24 h: (etichetta, id). Persi in uscita = righe chiuse `failed`; senza ricevuta = WhatsApp
    `sent` da oltre un'ora senza `delivered_at` (la ricevuta arriva in 0,6 s al p95); eventi Discord doppi = messaggi con
    una riga `doppione` (lo stesso evento consegnato da più sessioni del gateway)."""
    db = connect(db_path)
    day, hour = now - 86_400_000, now - 3_600_000
    q = lambda sql, *a: [r[0] for r in db.execute(sql, a)]
    return [
        ("messaggi persi in uscita (failed) nelle ultime 24 h", q("SELECT id FROM outbox WHERE status = 'failed' AND next_at > ?", day)),
        ("messaggi WhatsApp senza ricevuta di consegna dopo un'ora", q(
            "SELECT id FROM outbox WHERE channel = 'whatsapp' AND status = 'sent' AND remote_id IS NOT NULL AND delivered_at IS NULL"
            " AND origin NOT LIKE 'chiamata%' AND origin NOT LIKE 'revoca%' AND sent_at BETWEEN ? AND ?", day, hour)),
        ("eventi Discord arrivati più volte nelle ultime 24 h", q("SELECT DISTINCT detail FROM log WHERE what = 'doppione' AND t > ?", day)),
        # 02/12: prima «senza risposta» si contava per turno; una conversazione ferma sull'ultimo messaggio del proprietario,
        # una promessa senza seguito o un lavoro annunciato e perso non accendevano il rosso
        ("senza_risposta", unanswered_owner_turns(db, now)),
        ("promessa_senza_seguito", promises_without_follow_up(db, now)),
        ("lavoro_non_seguito", safe(lambda: q("SELECT rowid FROM log WHERE what = 'lavoro_annunciato_non_seguito' AND t > ?", day))),
    ]


# 02/12: va tenuto UGUALE all'elenco di src/health.rs (stessa definizione di presa d'atto per Rust e per questo script)
ACK_WORDS = {"ok", "okay", "oki", "va", "bene", "benissimo", "grazie", "perfetto", "perfetta", "ottimo", "top", "sì", "si",
             "certo", "d'accordo", "daccordo", "ricevuto", "chiaro", "capito", "bravo"}
# invio di un bot che conta come seguito: i `bg:` sono avvisi automatici dei lavori, non risposte
BOT_SENDS = "SELECT chat, COALESCE(thread, ''), COALESCE(sent_at, created) FROM outbox WHERE status = 'sent' AND origin NOT LIKE 'bg:%'"
# A promise is also kept by the result of its job (`bg:<n>:esito…`), which says how the promised work went: on 01/01 a
# promise was red for 20 hours with three results already sent. It still does not answer a message the owner wrote.
# A failed result counts (`⚠️ …`: the person learns it did not work). A `⏸️` line does not, though it leaves under the
# same origin: it says the job is stalled or its result is unknown (`stale_pause_line`, `no_outcome_line` in src/wake.rs).
JOB_RESULTS = ("SELECT chat, COALESCE(thread, ''), COALESCE(sent_at, created) FROM outbox WHERE status = 'sent'"
               " AND origin LIKE 'bg:%:esito%' AND COALESCE(text, '') NOT LIKE '⏸%'")


def safe(f):
    # 02/12: un DB vecchio senza chat_log/promises/bg_jobs non deve far cadere lo script
    try:
        return f()
    except sqlite3.OperationalError:
        return []


def is_ack(text):
    """Presa d'atto: nessun «?», al massimo 4 parole (tolte punteggiatura ed emoji), tutte nell'elenco chiuso."""
    if "?" in text:
        return False
    words = re.sub(r"[^\w'\s]", " ", text.replace("’", "'").lower()).split()
    words = [w.strip("'") for w in words if w.strip("'")]
    return len(words) <= 4 and all(w in ACK_WORDS for w in words)


def last_bot_send(db, query=BOT_SENDS):
    last = {}
    for chat, thread, t in safe(lambda: db.execute(query).fetchall()):
        last[(chat, thread)] = max(last.get((chat, thread), t), t)
    return last


def unanswered_owner_turns(db, now):
    """DEF-A: per conversazione (chat + thread, account indifferente) l'ultimo evento è un turno del proprietario nato fra
    ora-24h e ora-1h, e il suo testo non è una presa d'atto. Torna gli id di quei turni."""
    def run():
        owner = db.execute(
            "SELECT id, chat, COALESCE(thread, ''), created, text FROM turns WHERE json_extract(meta, '$.owner') = 1"
            " AND COALESCE(json_extract(meta, '$.internal'), 0) = 0 AND chat_type <> 'cron' AND status <> 'pending'"
            " AND created <= ? ORDER BY created, id", (now,)).fetchall()
        last = {}
        for row in owner:
            last[(row[1], row[2])] = row
        bot = last_bot_send(db)
        out = []
        for conversation, (tid, chat, thread, created, text) in last.items():
            if not (now - 86_400_000 <= created <= now - 3_600_000) or bot.get(conversation, -1) >= created:
                continue
            if not (text or "").strip():
                hit = safe(lambda: db.execute(
                    "SELECT text FROM chat_log WHERE who LIKE '% proprietario' AND chat = ? AND COALESCE(thread, '') = ?"
                    " AND ABS(t - ?) <= 10000 ORDER BY ABS(t - ?) LIMIT 1", (chat, thread, created, created)).fetchall())
                text = hit[0][0] if hit else None
            # nessun testo: non è una presa d'atto
            if text is None or not is_ack(text):
                out.append(tid)
        return sorted(out)
    return safe(run)


# DEF-B: what a promise waits for is read from its «Resta aperto:» line, the fixed form Jarvis closes a status with
OPEN_LINE = re.compile(r"(?i)\bresta(?:no)? apert[oaie]\s*:?\s*([^\n]*)")
# a person: their yes, opinion or answer, or a name, a mention or «da te» as the one we wait on
WAITS_PERSON = re.compile(
    r"(?i:\b(?:il tuo|la tua|i tuoi|le tue|un tuo|il suo|la sua|le sue)\s+(?:(?:due|tre)\s+)?(?:ok\b|sì|codice\b|occhio|giudizio|parere|rispost|scelt|voto"
    r"|conferm|via\b|login|revisione|approvazione|valori))"
    r"|(?i:\b(?:l'ok|il sì|il via|l'approvazione|la risposta|la conferma|la scelta|il parere|il giudizio)\s+di\s)"
    r"|(?i:\b(?:ok|sì) tuo\b|\baspett\w+\s+che\s+(?:l[oaie]\s+)?\w+\s+tu\b)"
    r"|(?i:\bda\s+(?:te\b|<@))|\bda\s+[A-ZÀ-Ý][a-zà-ÿ]+"
    r"|(?i:\baspett\w+\s+(?:che\s+)?(?:te\b|tu\b|<@))|\b[Aa]spett\w+\s+(?:che\s+)?[A-ZÀ-Ý][a-zà-ÿ]+"
    r"|(?i:<@\w+>,?\s+mi\s+(?:dai|dici|confermi|mandi)\b)"
    r"|<@\w+>[^?]*\?")  # a question put to someone: «<@…>, ti va bene questa intro?»
# work of ours in the same line: the promise is still ours to keep, whoever else it also waits for
WAITS_US = re.compile(r"(?i)\bda (?:me|jarvis)\b|\brevisore\b|\bPC\b|\bMac\b|\bin coda\b|\bfinisco\b|\bcorreggo\b|\blettura\b|\bagente\b")
# «per la tarda mattinata di oggi, 29/12»: a time of day said in words, which the service does not store in due_at
LATE_MORNING = re.compile(r"(?i)\b(?:in|per la)\s+(?:tarda\s+)?mattinata(?:\s+di\s+(?:oggi|domani))?(?:,?\s+(\d{1,2})/(\d{1,2}))?")
# how long a promise closed as expired with nothing sent stays in the count
EXPIRED_SHOWN = 7 * 86_400_000


def waits_for_person(text):
    lines = OPEN_LINE.findall(text or "")
    if not lines:
        return False
    # the first sentence of the last such line: «Fine di tutto: …» and the rest say something else
    first = re.split(r"\.\s|(?i:\bfine di tutto)", lines[-1])[0]
    return bool(WAITS_PERSON.search(first)) and not WAITS_US.search(first)


def promised_by(text, created):
    """The deadline of a promise «in (tarda) mattinata», 13:00 local of the day it names; None when it says no such thing."""
    m = LATE_MORNING.search(text or "")
    if not m:
        return None
    day = time.localtime(created / 1000)
    year, month, mday = day.tm_year, day.tm_mon, day.tm_mday
    if m.group(1):
        mday, month = int(m.group(1)), int(m.group(2))
        year += month < day.tm_mon
    elif "domani" in m.group(0).lower():
        mday += 1
    return int(time.mktime((year, month, mday, 13, 0, 0, 0, 0, -1))) * 1000


def promises_without_follow_up(db, now):
    """DEF-B: promise at least 2 h old, open or expired in the last 7 days, past its deadline if it has one, not waiting for a
    person, with no bot send in the same conversation after created + 60 s."""
    def run():
        bot = last_bot_send(db, f"{BOT_SENDS} UNION ALL {JOB_RESULTS}")
        rows = db.execute(
            "SELECT id, chat, COALESCE(thread, ''), created, text, due_at FROM promises WHERE created <= ?"
            " AND (closed IS NULL OR (closed_text = 'scaduta' AND closed >= ?))",
            (now - 7_200_000, now - EXPIRED_SHOWN)).fetchall()
        return sorted(pid for pid, chat, thread, created, text, due in rows
                      if bot.get((chat, thread), -1) <= created + 60_000
                      and (due or promised_by(text, created) or 0) <= now
                      and not waits_for_person(text))
    return safe(run)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--days", type=float, default=7)
    ap.add_argument("--list-days", type=float, default=3, help="giorni per l'elenco dei messaggi del proprietario senza risposta")
    ap.add_argument("--thresholds", action="store_true", help="esce 1 se una soglia è superata")
    ap.add_argument("--only", metavar="KEY", help="con --thresholds: esce 1 solo se è rossa questa voce, senza toccare la board")
    ap.add_argument("--max-rows", type=int, default=25)
    ap.add_argument("--board", default=os.environ.get("TOPICS_URL"), help="URL del server Topics: con --thresholds, il rosso diventa una voce del «Ti aspetta» (token in TOPICS_TOKEN)")
    ap.add_argument("--board-project", default=os.environ.get("TOPICS_BOARD_PROJECT"), help="id della board che riceve le voci")
    ap.add_argument("--board-state", default=os.path.join(APP, "reliability-board.json"))
    ap.add_argument("--db", default=os.path.join(APP, "channels.sqlite"))
    ap.add_argument("--config", default=os.path.join(APP, "config.json"))
    args = ap.parse_args()
    if args.only and not args.thresholds:
        ap.error("--only vale con --thresholds.")
    if args.thresholds and not args.only and bool(args.board) != bool(args.board_project):
        ap.error("Per sincronizzare «Ti aspetta» servono sia --board sia --board-project.")
    sys.exit(analyse(args))


if __name__ == "__main__":
    main()
