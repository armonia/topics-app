#!/usr/bin/env python3 -I
"""Misura cosa si perde quando jarvis-channels riparte a metà lavoro. Mai la home vera: tutto in una cartella temporanea.
Uso: misura.py <caso> <TERM|KILL>   casi: muro, topics, outbox, cron
Emula launchd: il segnale va al solo processo principale; a processo uscito (o dopo ExitTimeOut=20 s) SIGKILL al gruppo
(AbandonProcessGroup assente = false). Prima del SIGKILL al gruppo si guarda se i figli sono ancora vivi da soli."""
import json, os, signal, sqlite3, subprocess, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

S = os.path.dirname(os.path.abspath(__file__))
BIN = os.environ.get("JC_BIN") or os.path.join(S, "../../target/release/jarvis-channels")
TOOLS = os.path.dirname(S)
OWNER, GROUP = 424242, -777

st = {"mode": "ok", "uid": 900000, "mid": 5000, "updates": [], "sent": [], "attempts": [],
      "chat_posts": [], "keys": {}, "gens": 0, "msgs": {}, "aborts": 0}
lock = threading.Lock()


def upd(text, chat):
    with lock:
        st["uid"] += 1; st["mid"] += 1
        kind = "private" if chat > 0 else "group"
        st["updates"].append({"update_id": st["uid"], "message": {"message_id": st["mid"], "date": int(time.time()), "text": text,
            "from": {"id": 31337 if chat < 0 else OWNER, "is_bot": False, "first_name": "Ospite" if chat < 0 else "Owner"},
            "chat": {"id": chat, "type": kind, "title": "Gruppo prova"}}})


def generate(mid, umid):
    # il turno vive dentro Topics: va avanti anche se chi lo segue cade (come il server vero)
    with lock:
        st["gens"] += 1
    for i in range(15):
        time.sleep(1)
        with lock:
            st["msgs"][mid]["content"] += f"t{i} "
    with lock:
        st["msgs"][mid]["content"] = "RISPOSTA TOPICS completa"
        st["msgs"][mid]["partial"] = False


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n) if n else b""
        ct = self.headers.get("Content-Type", "")
        if "json" in ct and raw:
            return json.loads(raw)
        if raw:
            return {k: v[0] for k, v in parse_qs(raw.decode()).items()}
        return {k: v[0] for k, v in parse_qs(urlparse(self.path).query).items()}

    def send(self, code, v):
        b = json.dumps(v).encode()
        self.send_response(code); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(b)))
        self.end_headers(); self.wfile.write(b)

    def do_GET(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def do_PATCH(self):
        self.body(); self.send(200, {})

    def route(self, method):
        p = urlparse(self.path).path
        a = self.body() if method == "POST" else {k: v[0] for k, v in parse_qs(urlparse(self.path).query).items()}
        if p.startswith("/botfinto/"):
            return self.tg(p.rsplit("/", 1)[1], a)
        if p == "/api/topics" and method == "POST":
            return self.send(200, {"id": "t1", "sessionKey": "sk1"})
        if p == "/api/chat/abort":
            with lock:
                st["aborts"] += 1
            return self.send(200, {})
        if p == "/api/chat":
            return self.chat(a)
        if p.startswith("/api/topics/t1/messages/"):
            mid = p.rsplit("/", 1)[1]
            with lock:
                m = dict(st["msgs"].get(mid, {}))
            return self.send(200 if m else 404, {"message": m})
        if p == "/api/topics/t1/messages":
            with lock:
                ms = list(st["msgs"].values())
            return self.send(200, {"messages": sorted(ms, key=lambda m: m["n"])})
        return self.send(200, {"ok": True, "result": True})

    def chat(self, a):
        key = self.headers.get("x-idempotency-key")
        with lock:
            st["chat_posts"].append(key)
            seen = st["keys"].get(key)
        if seen:
            return self.send(409, {"code": "duplicate_message", "messageId": seen})
        with lock:
            n = len(st["msgs"])
            umid, mid = f"u{n}", f"a{n}"
            st["msgs"][umid] = {"id": umid, "role": "user", "content": a["messages"][0]["content"][:40], "n": n}
            st["msgs"][mid] = {"id": mid, "role": "assistant", "content": "", "partial": True, "n": n + 1}
            st["keys"][key] = umid
        threading.Thread(target=generate, args=(mid, umid), daemon=True).start()
        self.send_response(200); self.send_header("Content-Type", "text/event-stream"); self.end_headers()
        try:
            self.wfile.write(f'data: {json.dumps({"turn": {"messageId": mid}})}\n\n'.encode()); self.wfile.flush()
            while True:
                time.sleep(1)
                with lock:
                    m = dict(st["msgs"][mid])
                if not m["partial"]:
                    self.wfile.write(f'data: {json.dumps({"choices": [{"delta": {"content": m["content"]}}]})}\n\ndata: [DONE]\n\n'.encode())
                    self.wfile.flush(); return
                self.wfile.write(b'data: {"ping":1}\n\n'); self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def tg(self, method, a):
        if method == "getMe":
            return self.send(200, {"ok": True, "result": {"id": 999, "is_bot": True, "first_name": "Banco", "username": "banco_bot"}})
        if method == "getUpdates":
            off, end = int(a.get("offset") or 0), time.time() + min(float(a.get("timeout") or 0), 5)
            while True:
                with lock:
                    st["updates"] = [u for u in st["updates"] if u["update_id"] >= off]
                    out = list(st["updates"])
                if out or time.time() >= end:
                    return self.send(200, {"ok": True, "result": out})
                time.sleep(0.2)
        if method in ("sendMessage", "editMessageText"):
            text = a.get("text", "")
            with lock:
                st["attempts"].append({"t": time.time(), "text": text})
                st["sent"].append({"t": time.time(), "text": text})
                st["mid"] += 1; mid = st["mid"]; mode = st["mode"]
            if mode == "slow":
                # arrivato al destinatario, ma la conferma tarda: il processo muore prima di saperlo
                time.sleep(15)
            return self.send(200, {"ok": True, "result": {"message_id": mid, "date": int(time.time()), "text": text, "chat": {"id": OWNER, "type": "private"}}})
        return self.send(200, {"ok": True, "result": True})


def sent(mark):
    with lock:
        return sum(mark in m["text"] for m in st["sent"])


def alive(pid):
    try:
        os.kill(pid, 0); return True
    except OSError:
        return False


def pgrp_members(pgid):
    out = subprocess.run(["ps", "-A", "-o", "pid=,pgid=,command="], capture_output=True, text=True).stdout
    return [l.strip() for l in out.splitlines() if l.split()[1:2] == [str(pgid)]]


def note_rows(home, what):
    c = sqlite3.connect(f"{home}/channels.sqlite")
    try:
        return c.execute("SELECT t, detail FROM log WHERE what = ? ORDER BY rowid", (what,)).fetchall()
    except sqlite3.Error:
        return []
    finally:
        c.close()


def start(home, env):
    log = open(f"{home}/processo.log", "a")
    t0 = time.time()
    p = subprocess.Popen([BIN, "run"], env=env, stdout=log, stderr=log, start_new_session=True)
    while time.time() - t0 < 20 and len(note_rows(home, "avvio")) < 1 + start.boots.get(home, 0):
        time.sleep(0.05)
    start.boots[home] = start.boots.get(home, 0) + 1
    return p, time.time() - t0
start.boots = {}


def stop(p, sig):
    """Come launchd: segnale al principale; uscito (o dopo 20 s), i figli del gruppo ancora vivi prendono SIGKILL."""
    t0 = time.time()
    os.kill(p.pid, signal.SIGTERM if sig == "TERM" else signal.SIGKILL)
    try:
        p.wait(timeout=20)
    except subprocess.TimeoutExpired:
        os.kill(p.pid, signal.SIGKILL); p.wait()
    exit_s = time.time() - t0
    time.sleep(0.5)
    left = pgrp_members(p.pid)
    try:
        os.killpg(p.pid, signal.SIGKILL)
    except OSError:
        pass
    return exit_s, left


def main():
    case, sig = sys.argv[1], sys.argv[2]
    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    home = tempfile.mkdtemp(prefix=f"jc-riavvio-{case}-{sig}-")
    uhome, ws = f"{home}/userhome", f"{home}/ws"
    os.makedirs(uhome); os.makedirs(ws)
    calls = f"{home}/calls.log"; open(calls, "w").close()
    fake_engine = f"{home}/motore.sh"
    with open(fake_engine, "w") as f:
        f.write("#!/bin/sh\nt=$(cat)\necho \"OUTBOX risposta a $t\"\n")
    os.chmod(fake_engine, 0o755)
    cfg = {"channels": {"finto": {"base": f"http://127.0.0.1:{port}/botfinto"}},
           "turno": {"cmd": [fake_engine] if case == "outbox" else [], "maxSeconds": 120},
           "regole": {"owners": [f"finto:{OWNER}"], "dm": {"finto": [str(OWNER)]},
                      "groups": [{"channel": "finto", "chat": str(GROUP), "active": True, "mention": False}]},
           "main": {"channel": "finto", "chat": str(OWNER)}}
    json.dump(cfg, open(f"{home}/config.json", "w"))
    json.dump({"agents": {"main": {"workspace": ws}}, "policy": f"{S}/guard/policy.js", "topics": f"http://127.0.0.1:{port}"}, open(f"{home}/engine.json", "w"))
    jobs = []
    if case == "cron":
        jobs = [{"id": "c1", "name": "c1", "paused": False, "schedule": {"kind": "every", "minutes": 1},
                 "run": {"kind": "command", "argv": ["/bin/sh", "-c", f"echo \"$(date +%s) cron start $$\" >> {calls}; sleep 25; echo \"$(date +%s) cron end $$\" >> {calls}; echo CRONFATTO"]},
                 "deliver": {"channel": "finto", "chat": str(OWNER)}}]
    json.dump(jobs, open(f"{home}/jobs.json", "w"))
    env = dict(os.environ, JARVIS_CHANNELS_HOME=home, HOME=uhome, CLAUDE_BIN=f"{S}/bin/claude", CALLS=calls, JC=BIN,
               JARVIS_CHANNELS_TOOLS=TOOLS)
    env.pop("JARVIS_QUADRA_URL", None)

    p, boot1 = start(home, env)
    t_begin = time.time()
    if case == "muro":
        upd("fammi la lista dei clienti", GROUP)
        ready = lambda: "sleep pid" in open(calls).read()
    elif case == "topics":
        upd("dimmi il meteo", OWNER)
        ready = lambda: st["gens"] >= 1
    elif case == "outbox":
        st["mode"] = "slow"
        upd("ciao", OWNER)
        ready = lambda: sent("OUTBOX risposta") >= 1
    elif case == "cron":
        ready = lambda: "cron start" in open(calls).read()
    end = time.time() + 90
    while not ready() and time.time() < end:
        time.sleep(0.2)
    assert ready(), "il lavoro non è partito"
    time.sleep(2)
    t_sig = time.time()
    exit_s, left = stop(p, sig)
    st["mode"] = "ok"
    time.sleep(1)
    p2, boot2 = start(home, env)
    t_up = time.time()
    # si aspetta che il lavoro finisca davvero
    time.sleep(45 if case != "cron" else 40)
    stop(p2, "TERM")
    c = sqlite3.connect(f"{home}/channels.sqlite")
    turns = c.execute("SELECT id, status FROM turns").fetchall()
    outbox = c.execute("SELECT text, status, attempts FROM outbox").fetchall()
    res = {"caso": case, "segnale": sig, "home": home,
           "avvio_s": round(boot1, 2), "uscita_dopo_segnale_s": round(exit_s, 2), "riavvio_pronto_s": round(boot2, 2),
           "fermo_totale_s": round(t_up - t_sig, 2),
           "figli_vivi_a_principale_morto": left,
           "calls": open(calls).read().splitlines(),
           "inviati": [m["text"] for m in st["sent"]],
           "turni": turns, "outbox": outbox,
           "topics_post_chat": len(st["chat_posts"]), "topics_generazioni": st["gens"], "topics_abort": st["aborts"],
           "turni_ripresi": note_rows(home, "avvio")}
    print(json.dumps(res, ensure_ascii=False, indent=1))
    srv.shutdown()


if __name__ == "__main__":
    main()
