"""reliability.py: un messaggio del proprietario entrato nel turno in corso (steer «preso») ha la risposta di quel turno.
Prima contava come «senza risposta» (17/11-01/12: 69 degli 89) e la barra era rossa per un artefatto della misura.
Uso: python3 -I scripts/test_reliability.py"""
import json
import os
import shlex
import sqlite3
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
SCHEMA = """
CREATE TABLE turns (id INTEGER PRIMARY KEY, key TEXT, channel TEXT, chat TEXT, thread TEXT, chat_type TEXT, text TEXT,
  status TEXT, created INTEGER, meta TEXT, error TEXT, runner INTEGER);
CREATE TABLE seen (channel TEXT, msg_id TEXT, t INTEGER);
CREATE TABLE outbox (id INTEGER PRIMARY KEY, channel TEXT, chat TEXT, thread TEXT, text TEXT, origin TEXT, status TEXT,
  attempts INTEGER DEFAULT 0, next_at INTEGER, created INTEGER, error TEXT, media TEXT, remote_id TEXT, sent_at INTEGER,
  delivered_at INTEGER, read_at INTEGER);
CREATE TABLE log (t INTEGER, what TEXT, detail TEXT);
CREATE TABLE chat_log (channel TEXT, chat TEXT, thread TEXT, t INTEGER, who TEXT, text TEXT);
CREATE TABLE promises (id INTEGER PRIMARY KEY, channel TEXT, chat TEXT, thread TEXT, text TEXT, created INTEGER, closed INTEGER,
  closed_text TEXT, owner INTEGER DEFAULT 0, nudges INTEGER DEFAULT 0, due_at INTEGER);
CREATE TABLE bg_jobs (id INTEGER PRIMARY KEY, turn_id INTEGER, key TEXT, channel TEXT, chat TEXT, thread TEXT, chat_type TEXT,
  kind TEXT, ref TEXT, label TEXT, meta TEXT, started INTEGER, ended INTEGER, state TEXT DEFAULT 'running');
"""
# senza le tabelle nuove: un DB di prima del 02/12
OLD_SCHEMA = SCHEMA.split("CREATE TABLE chat_log")[0]
sys.path.insert(0, HERE)
import reliability  # noqa: E402


def run(rows_turns, rows_outbox):
    d = tempfile.mkdtemp()
    db = os.path.join(d, "channels.sqlite")
    c = sqlite3.connect(db)
    c.executescript(SCHEMA)
    c.executemany("INSERT INTO turns (id, key, channel, chat, thread, chat_type, text, status, created, meta, error) VALUES (?,?,?,?,?,?,?,?,?,?,?)", rows_turns)
    c.executemany("INSERT INTO outbox (id, channel, chat, text, origin, status, next_at, created, sent_at) VALUES (?,?,?,?,?,?,?,?,?)", rows_outbox)
    c.commit()
    c.close()
    p = subprocess.run([sys.executable, "-I", os.path.join(HERE, "reliability.py"), "--days", "1", "--thresholds", "--db", db, "--config", os.path.join(d, "nessuna.json")], capture_output=True, text=True)
    return p.returncode, p.stdout + p.stderr


def main():
    # never a real board: the script takes its address from these
    for name in ("TOPICS_URL", "TOPICS_BOARD_PROJECT"):
        os.environ.pop(name, None)
    now = int(time.time() * 1000)
    owner = json.dumps({"owner": True, "msg_id": None})
    key = "discord:g:th"
    turns = [
        (1, key, "discord", "g", "th", "group", "rifai la slide 4", "done", now - 600_000, owner, None),
        # arrivato mentre il turno 1 lavorava, letto da lui
        (2, key, "discord", "g", "th", "group", "e la 6?", "unito", now - 500_000, owner, "steer:s1:preso"),
    ]
    outbox = [(1, "discord", "g", "", "turno:1", "sent", now - 400_000, now - 400_000, now - 400_000)]
    code, out = run(turns, outbox)
    assert code == 0, f"il messaggio unito ha la risposta del turno 1, la barra è verde:\n{out}"
    # senza nessuna risposta del turno 1 il messaggio unito resta senza risposta: la barra si accende
    code, out = run(turns, [])
    assert code == 1 and "risposta mancante al proprietario" in out, out
    test_delivery_checks(now)
    test_answer_from_the_joined_turn(now)
    test_a_send_before_a_joined_message_is_not_its_answer(now)
    test_background_registration_after_turn_closed(now)
    test_board_entry_follows_threshold_text()
    test_promises_waiting_due_and_expired()
    test_a_job_result_keeps_the_promise_and_answers_nobody(now)
    test_the_results_of_promise_3522()
    test_a_stuck_turn_is_a_silent_one(now)
    print("ok")


def build(schema, sql):
    d = tempfile.mkdtemp()
    db = os.path.join(d, "channels.sqlite")
    c = sqlite3.connect(db)
    c.executescript(schema)
    for q, rows in sql:
        c.executemany(q, rows)
    c.commit()
    c.close()
    return db


def checks(db, now):
    return dict(reliability.delivery_last_day(db, now))


def test_answer_from_the_joined_turn(now):
    """A row answered by the turn its message had joined (`jc s` under that turn's id) is not left without an answer."""
    at = now - 300_000
    owner = json.dumps({"owner": True})
    turns = [(1, "discord:c", "discord", "c", "t", "group", "rifai il sito", "done", now - 600_000, owner),
             (2, "discord:c", "discord", "c", "t", "group", "è online?", "done", now - 400_000, owner)]
    outbox = [(1, "discord", "c", "t", "invio:1", "sent", at, at)]
    sql = [("INSERT INTO turns (id, key, channel, chat, thread, chat_type, text, status, created, meta) VALUES (?,?,?,?,?,?,?,?,?,?)", turns),
           ("INSERT INTO outbox (id, channel, chat, thread, origin, status, created, sent_at) VALUES (?,?,?,?,?,?,?,?)", outbox)]
    code, out = run_db(build(SCHEMA, sql))
    assert "risposta mancante al proprietario" in out, out
    line = [("INSERT INTO log VALUES (?,?,?)", [(now - 100_000, "risposta_dal_turno_in_volo", f"turno:2 invio:1 {at}")])]
    code, out = run_db(build(SCHEMA, sql + line))
    assert "risposta mancante al proprietario" not in out, out


def test_a_send_before_a_joined_message_is_not_its_answer(now):
    """A message that joined a turn in flight is not answered by what that turn sent before it arrived."""
    owner = json.dumps({"owner": True})
    turns = [(1, "discord:c", "discord", "c", "t", "group", "rifai il sito", "done", now - 600_000, owner, None),
             (2, "discord:c", "discord", "c", "t", "group", "è online?", "unito", now - 400_000, owner, "steer:x:preso")]
    for at, missing in ((now - 500_000, True), (now - 300_000, False)):
        outbox = [(1, "discord", "c", "t", "invio:1", "sent", at, at)]
        sql = [("INSERT INTO turns (id, key, channel, chat, thread, chat_type, text, status, created, meta, error) VALUES (?,?,?,?,?,?,?,?,?,?,?)", turns),
               ("INSERT INTO outbox (id, channel, chat, thread, origin, status, created, sent_at) VALUES (?,?,?,?,?,?,?,?)", outbox)]
        code, out = run_db(build(SCHEMA, sql))
        assert ("risposta mancante al proprietario" in out) is missing, out


def test_background_registration_after_turn_closed(now):
    """A later background registration does not keep a finished chat turn open."""
    origin = now - 60 * 60_000
    turns = [(1, "discord:c", "discord", "c", "t", "group", "test", "done", origin, '{"owner": true}')]
    outbox = [(1, "discord", "c", "t", "turno:1", "sent", origin + 30_000, origin + 30_000)]
    logs = [(origin + 30_000, "testo_finale_privato", "turno:1"), (origin + 50 * 60_000, "bg_registrati", "turno:1")]
    db = build(SCHEMA, [
        ("INSERT INTO turns (id, key, channel, chat, thread, chat_type, text, status, created, meta) VALUES (?,?,?,?,?,?,?,?,?,?)", turns),
        ("INSERT INTO outbox (id, channel, chat, thread, origin, status, created, sent_at) VALUES (?,?,?,?,?,?,?,?)", outbox),
        ("INSERT INTO log VALUES (?,?,?)", logs),
    ])
    code, out = run_db(db)
    assert code == 0 and "Soglie: verde" in out, out


def run_bar(key, db):
    sent = []
    state = os.path.join(tempfile.mkdtemp(), "state.json")
    reliability.sync_board([(key, "1 case")], "p", state, lambda m, p, body=None: sent.append(body) or {"id": "c", "status": "review"})
    # an unreachable board: a bar that tried to write there would exit 2
    env = {**os.environ, "TOPICS_URL": "http://127.0.0.1:1", "TOPICS_BOARD_PROJECT": "p"}
    return subprocess.run([*shlex.split(sent[0]["bar"]), "--db", db], cwd=tempfile.gettempdir(), env=env, capture_output=True).returncode


def test_delivery_checks(now):
    """02/12: conversazione ferma sull'ultimo messaggio del proprietario, promessa senza seguito, lavoro annunciato perso."""
    H = 3_600_000
    owner = json.dumps({"owner": True})
    T = "INSERT INTO turns (id, key, channel, chat, thread, chat_type, text, status, created, meta) VALUES (?,?,?,?,?,?,?,?,?,?)"
    O = "INSERT INTO outbox (id, channel, chat, thread, text, origin, status, next_at, created, sent_at) VALUES (?,?,?,?,?,?,?,?,?,?)"
    turns = [
        # 10: richiesta vera, nessuna risposta: accende
        (10, "k", "discord", "c10", "t", "group", "rifai la tabella", "done", now - 2 * H, owner),
        # 11: presa d'atto con punteggiatura ed emoji: non accende
        (11, "k", "discord", "c11", "t", "group", "Ok, grazie! \U0001F44D", "done", now - 2 * H, owner),
        # 12: «ok manda» non è una presa d'atto: accende
        (12, "k", "discord", "c12", "t", "group", "Ok manda", "done", now - 2 * H, owner),
        # 13: risposta partita dall'altro account dello stesso canale: non accende
        (13, "k", "discord", "c13", "t", "group", "rifai la tabella", "done", now - 2 * H, owner),
        # 14: testo vuoto, la riga di chat_log è una presa d'atto: non accende
        (14, "k", "discord", "c14", None, "group", "", "done", now - 2 * H, owner),
        # 15: testo vuoto e nessuna riga di chat_log: conta come non presa d'atto, accende
        (15, "k", "discord", "c15", None, "group", "", "done", now - 2 * H, owner),
        # 16: domanda corta: il «?» basta a non essere presa d'atto, ma è nata da meno di un'ora: non accende
        (16, "k", "discord", "c16", None, "group", "ok?", "done", now - 30 * 60_000, owner),
    ]
    outbox = [
        (1, "discord:visione", "c13", "t", "fatto", "turno:13", "sent", now - H, now - H, now - H),
        # un avviso `bg:` non è un seguito
        (2, "discord", "c10", "t", "lavoro avviato", "bg:job:1", "sent", now - H, now - H, now - H),
        # 3: segue la promessa 21 dopo più di un minuto
        (3, "discord", "p21", "", "ecco", "turno:99", "sent", now - 2 * H, now - 2 * H, now - 2 * H),
        # 4: per la promessa 22 c'è solo un avviso `bg:`
        (4, "whatsapp", "p22", None, "lavoro avviato", "bg:job:2", "sent", now - 2 * H, now - 2 * H, now - 2 * H),
    ]
    chat_log = [("discord", "c14", None, now - 2 * H + 3000, "Utente proprietario", "perfetto")]
    P = "INSERT INTO promises (id, channel, chat, thread, text, created, closed) VALUES (?,?,?,?,?,?,?)"
    promises = [
        (20, "discord", "p20", None, "te lo mando fra poco", now - 3 * H, None),
        (21, "discord", "p21", None, "te lo mando fra poco", now - 3 * H, None),
        (22, "whatsapp", "p22", None, "te lo mando fra poco", now - 3 * H, None),
        # chiusa: non conta
        (23, "discord", "p23", None, "te lo mando fra poco", now - 3 * H, now - H),
        # troppo giovane: non conta
        (24, "discord", "p24", None, "te lo mando fra poco", now - H, None),
    ]
    logs = [(now - H, "lavoro_annunciato_non_seguito", "turno:5 discord:c ripetuto"),
            (now - 30 * H, "lavoro_annunciato_non_seguito", "turno:4 discord:c vecchio")]
    db = build(SCHEMA, [(T, turns), (O, outbox), ("INSERT INTO chat_log VALUES (?,?,?,?,?,?)", chat_log), (P, promises),
                        ("INSERT INTO log VALUES (?,?,?)", logs)])
    got = checks(db, now)
    assert got["senza_risposta"] == [10, 12, 15], got
    assert got["promessa_senza_seguito"] == [20, 22], got
    assert got["lavoro_non_seguito"] == [1], got
    assert reliability.is_ack("Va bene, grazie") and reliability.is_ack("d’accordo!") and not reliability.is_ack("ok ok ok ok ok")
    # ogni voce accende il rosso dello script
    code, out = run_db(db)
    assert code == 1 and "3 senza_risposta" in out and "2 promessa_senza_seguito" in out and "1 lavoro_non_seguito" in out, out
    # the bar written on an alarm card runs as it is: red on its own entry only, and never on the board
    assert run_bar("lavoro_non_seguito", db) == 1 and run_bar("p90_prima_risposta", db) == 0
    # un DB vecchio senza chat_log, promises e bg_jobs non fa cadere lo script
    old = build(OLD_SCHEMA, [(T, turns)])
    got = checks(old, now)
    assert got["senza_risposta"] == [10, 12, 13, 14, 15], got  # senza outbox e chat_log: 13 e 14 restano senza risposta
    assert got["promessa_senza_seguito"] == [] and got["lavoro_non_seguito"] == [], got
    code, out = run_db(old)
    assert "Traceback" not in out, out


def test_board_entry_follows_threshold_text():
    """An open entry whose threshold text changes gets one new question, with the card status left alone."""
    calls = []

    def api(method, path, body=None):
        calls.append((method, path, body))
        return {"id": "card1", "status": "review"}

    state = os.path.join(tempfile.mkdtemp(), "state.json")
    sync = lambda text: reliability.sync_board([("promessa_senza_seguito", text)], "p", state, api)
    sync("2 promessa_senza_seguito (3193, 3201)")
    since = calls[0][2]["human_ask"].split("Rosso dal ")[1]
    calls.clear()
    four = "4 promessa_senza_seguito (3193, 3201, 3293, 3295)"
    sync(four)
    assert calls == [("PATCH", "/api/boards/p/tasks/card1",
                      {"human_ask": f"{four}. Rosso dal {since}", "human_ask_class": "decision"})], calls
    calls.clear()
    sync(four)
    assert calls == [], calls
    # a state file written before the text was stored: one update, then silence
    with open(state, "w", encoding="utf-8") as f:
        json.dump({"promessa_senza_seguito": "card1"}, f)
    sync(four)
    sync(four)
    assert len(calls) == 1 and calls[0][0] == "PATCH" and set(calls[0][2]) == {"human_ask", "human_ask_class"}, calls


def test_promises_waiting_due_and_expired():
    """A wait for a person and a deadline ahead are not missed promises; one expired with nothing sent still is."""
    H = 3_600_000
    at = lambda day, hour: int(time.mktime((2026, 12, day, hour, 0, 0, 0, 0, -1))) * 1000
    now = at(29, 11)
    old = now - 3 * H
    P = "INSERT INTO promises (id, chat, text, created, closed, closed_text, due_at) VALUES (?,?,?,?,?,?,?)"
    waiting = [
        "Resta aperto: aspetto <@92> per riaccenderlo e <@75> sulle due descrizioni.",
        "<@15> ti va? Resta aperto: aspetto il tuo ok.",
        "Fatto: in anteprima. Resta aperto: aspetto il tuo parere sulla landing e le correzioni dell'app.",
        "Resta aperto: aspetto l'ok di Giuseppe.",
        "Resta aperto: aspetto la scelta di Attilio sui limiti.",
        "Resta aperto: aspetto che lo accenda tu, Attilio.",
        "Pronta da provare. Resta aperto: <@92>, ti va bene questa intro? Per me sì.",
    ]
    ours = [
        "Resta aperto: aspetto il PC libero. Fine di tutto: domani.",
        "Resta aperto: aspetto il tuo sì e il PC libero.",
        "Resta aperto: aspetto da te il soffitto e da me le immagini.",
        "Resta aperto: aspetto il sì del revisore, poi ti mando i video.",
        "Resta aperto: <@92>, finisco la tabella e te la mando. Va bene così?",
    ]
    morning = "le prime immagini restano per la tarda mattinata di oggi, 29/12. Resta aperto: aspetto da me quelle immagini."
    rows = [(i, f"w{i}", text, old, None, None, None) for i, text in enumerate(waiting, 1)]
    rows += [(i, f"u{i}", text, old, None, None, None) for i, text in enumerate(ours, 11)]
    rows += [
        (20, "c20", "te lo mando alle 18", old, None, None, at(29, 18)),
        (21, "c21", "te lo mando alle 10", old, None, None, at(29, 10)),
        (22, "c22", morning, at(29, 1), None, None, None),
        (30, "c30", ours[0], now - 30 * H, now - 6 * H, "scaduta", None),
        (31, "c31", ours[0], now - 30 * H, now - 6 * H, "scaduta", None),  # followed by a send
        (32, "c32", waiting[1], now - 30 * H, now - 6 * H, "scaduta", None),
        (33, "c33", ours[0], now - 30 * H, now - 6 * H, "chiusa dal battito: CHIUSE: #33", None),
        (34, "c34", ours[0], now - 240 * H, now - 216 * H, "scaduta", None),  # older than a week
    ]
    O = "INSERT INTO outbox (id, chat, origin, status, sent_at) VALUES (?,?,?,?,?)"
    db = build(SCHEMA, [(P, rows), (O, [(1, "c31", "turno:1", "sent", now - 20 * H)])])
    got = lambda t: reliability.promises_without_follow_up(sqlite3.connect(db), t)
    assert got(now) == [11, 12, 13, 14, 15, 21, 30], got(now)
    assert got(at(29, 19)) == [11, 12, 13, 14, 15, 20, 21, 22, 30], got(at(29, 19))


def test_a_job_result_keeps_the_promise_and_answers_nobody(now):
    """The result of the promised job is its follow-up; a progress line is not, and neither answers the owner's message."""
    H = 3_600_000
    P = "INSERT INTO promises (id, chat, text, created) VALUES (?,?,?,?)"
    O = "INSERT INTO outbox (id, chat, origin, status, sent_at) VALUES (?,?,?,?,?)"
    T = "INSERT INTO turns (id, chat, chat_type, text, status, created, meta) VALUES (?,?,?,?,?,?,?)"
    text = "ci lavoro, ti scrivo qui l'esito."
    promises = [(40, "written", text, now - 5 * H), (41, "automatic", text, now - 5 * H), (42, "progress", text, now - 5 * H),
                (43, "failed", text, now - 5 * H)]
    outbox = [(1, "written", "bg:7:esito:514f961e", "sent", now - H), (2, "automatic", "bg:8:esito", "sent", now - H),
              (3, "progress", "bg:9:45", "sent", now - H), (4, "failed", "bg:10:esito", "failed", now - H),
              (5, "owner", "bg:11:esito", "sent", now - H)]
    turns = [(1, "owner", "group", "rifai la tabella", "done", now - 2 * H, '{"owner": true}')]
    got = checks(build(SCHEMA, [(P, promises), (O, outbox), (T, turns)]), now)
    assert got["promessa_senza_seguito"] == [42, 43] and got["senza_risposta"] == [1], got


def test_the_results_of_promise_3522():
    """Promise 3522 (31/12 10:38, in a thread): its results left at 19:52, 20:58 and 7:47. A `⏸️` line is not one."""
    at = lambda year, month, day, hour, minute: int(time.mktime((year, month, day, hour, minute, 0, 0, 0, -1))) * 1000
    made, now = at(2026, 12, 31, 10, 38), at(2027, 1, 1, 9, 27)
    P = "INSERT INTO promises (id, chat, thread, text, created) VALUES (?,?,?,?,?)"
    O = "INSERT INTO outbox (id, chat, thread, text, origin, status, sent_at) VALUES (?,?,?,?,?,?,?)"
    promise = [(3522, "c", "t", "ci lavoro, ti scrivo qui l'esito", made)]

    def red(*sends):
        rows = [(i, "c", "t", text, origin, "sent", sent) for i, (text, origin, sent) in enumerate(sends, 1)]
        return reliability.promises_without_follow_up(sqlite3.connect(build(SCHEMA, [(P, promise), (O, rows)])), now)

    assert red(("✅ scene: fatto", "bg:1:esito", at(2026, 12, 31, 19, 52)),
               ("✅ scene: rifatte", "bg:2:esito:514f961e", at(2026, 12, 31, 20, 58)),
               ("ecco i video", "bg:3:esito", at(2027, 1, 1, 7, 47))) == []
    assert red(("⚠️ scene: l'agente si è fermato prima di finire. L'ultima cosa che ha detto: monto", "bg:1:esito", now)) == []
    assert red(("⏸️ scene: non ho l'esito dell'agente, non so se il lavoro è stato fatto", "bg:1:esito", now),
               ("⏸️ scene: fermo da 9 ore sullo stesso passo, non so se è finito", "bg:2:esito", now),
               ("⏸️ scene: l'agente non risulta più al lavoro e non ha mandato l'esito.", "bg:3:esito", now),
               ("⏳ scene: partito", "bg:4:start", now), ("⏳ scene: fermo", "bg:5:fermo", now)) == [3522]


# @covers CHANNELS-MUTE-01
def test_a_stuck_turn_is_a_silent_one(now):
    """A long turn that keeps writing to the person is not stuck; one silent for over 30 minutes is."""
    M = 60_000
    start = now - 90 * M
    owner = json.dumps({"owner": True, "msg_id": None})
    T = "INSERT INTO turns (id, key, channel, chat, thread, chat_type, text, status, created, meta) VALUES (?,?,?,?,?,?,?,?,?,?)"
    O = "INSERT INTO outbox (id, chat, thread, origin, status, created, sent_at) VALUES (?,?,?,?,?,?,?)"
    L = "INSERT INTO log (t, what, detail) VALUES (?,?,?)"
    turns = [(i, f"discord:g:{chat}", "discord", chat, None, "group", "fai tutto", "done", start, owner)
             for i, chat in ((1, "updated"), (2, "mute"), (3, "wait-notice"), (4, "other-thread"), (5, "closed-early"))]
    sends = []

    def send(chat, origin, minute, status="sent", thread=None):
        sends.append((len(sends) + 1, chat, thread, origin, status, start + minute * M, start + minute * M))

    for minute in (2, 25, 50, 70):
        send("updated", "invio:1", minute)
    for turn, chat in ((2, "mute"), (3, "wait-notice"), (4, "other-thread")):
        send(chat, f"invio:{turn}", 2)
        send(chat, f"invio:{turn}", 58)
    # neither a message that never left nor one in another thread breaks the silence
    send("mute", "invio:2", 30, status="failed")
    send("other-thread", "invio:99", 30, thread="elsewhere")
    # a line with no turn id still reaches the person
    send("wait-notice", "attesa", 30)
    # closed after 2 minutes; a round hours later fails to read the launches under the same id, and writes again
    send("closed-early", "invio:5", 2)
    send("closed-early", "invio:5", 70)
    closes = [(start + 3 * M, "risposta_in_streaming", "turno:5"), (start + 71 * M, "bg_non_letto", "turno:5 unreadable")]
    closes += [(start + 75 * M, "testo_finale_privato", f"turno:{i} NO_REPLY") for i in (1, 2, 3, 4)]
    code, out = run_db(build(SCHEMA, [(T, turns), (O, sends), (L, closes)]))
    stuck = [line for line in out.splitlines() if line.startswith("Soglie:")][0]
    assert code == 1 and "2 turni di chat senza un messaggio alla persona per oltre 30 min" in stuck and "(2, 4)" in stuck, out


def run_db(db):
    p = subprocess.run([sys.executable, "-I", os.path.join(HERE, "reliability.py"), "--days", "1", "--thresholds", "--db", db,
                        "--config", os.path.join(os.path.dirname(db), "nessuna.json")], capture_output=True, text=True)
    return p.returncode, p.stdout + p.stderr


if __name__ == "__main__":
    main()
