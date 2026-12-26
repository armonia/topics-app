#!/usr/bin/env python3
"""stime: quanto ci mette davvero un lavoro, rispetto alla stima detta partendo.

Le sessioni di Claude Code partono con «⏳ Cosa: 30 min» o «stima 2 ore». Qui si legge, per ogni LAVORO, la stima detta
e il tempo vero: la somma dei tratti in cui l'agente lavora, attraverso i turni dello stesso transcript. Il lavoro dura
finché arriva una stima nuova (che ne apre un altro), o il transcript resta fermo più di 12 ore, o finisce il file; il
tempo in cui aspetta l'utente fra un turno e l'altro non è lavoro e va a parte (attesa_min). Se ne tira un fattore per
tipo: la mediana di vero/stimato e il p80. È l'Evidence-Based Scheduling (Spolsky,
FogBugz: la velocità storica di chi stima corregge la stima nuova) e il reference-class forecasting (Flyvbjerg: si
corregge con la distribuzione dei lavori dello stesso tipo, non con l'ottimismo del momento). Il tempo vero comprende
lo scope che cresce, non le attese dell'utente. Le correzioni si giudicano in walk-forward (stime misura): una correzione
che non batte la stima a occhio non si applica: serve almeno il 10% di errore in meno (in logaritmo) su almeno 30 lavori
valutati, oppure un errore che cala anche poco con una stima a occhio che sbaglia sempre dalla stessa parte (binomiale
esatta, p sotto 0,05: il 06/11 era dentro 29 volte su 84, p = 0,006), altrimenti «qui la correzione non aiuta», e
«stime misura» chiude con lo stesso verdetto di «stime correggi».
Si leggono anche i turni del motore nativo di Topics (le chat e gli agenti della board), che non
finiscono in nessun transcript: dal DB di Topics (STIME_TOPICS_DB, di norma topics-app/data/topics.db), aperto solo in
sola lettura, tabelle messages e topics. Ogni topic è un transcript (sid = id del topic) e solo quelli con messaggi nuovi
dall'ultimo giro si rileggono. Lì una riga dell'agente è un turno intero (parte a timestamp, dura latency_ms), e i messaggi
scritti dal server (sotto-agente finito, comando finito, obiettivo ancora aperto, ripresa dopo un riavvio) non sono
l'utente: non aprono un lavoro e non sono attesa. Le guardie automatiche (un hook di fine turno: nel DB la riga ha il
marchio hook-nudge, nei transcript comincia con «Stop hook feedback:») si contano a parte (guardie) e non sono attesa:
nel DB il buco prima di loro va in fermo_min. «messaggi» conta solo quello che l'utente ha scritto: non le guardie, né le
righe marchiate come scritte dalla macchina o da un agente. Se il DB manca la raccolta legge solo i transcript.
Una sessione derivata (fork o resume) porta la stessa cronologia sotto un altro sessionId: il lavoro si tiene una volta
sola (stessa partenza, riga e stima; resta la lettura più lunga).

  stime.py raccogli [--giorni N]       aggiorna il registro dai transcript e da Topics (solo ciò che è cambiato dall'ultima volta)
  stime.py fattore                     mediana e p80 di vero/stimato, in tutto e per tipo
  stime.py correggi "<stima>" [tipo]   la stima corretta col metodo migliore del walk-forward, o «la correzione non aiuta»
  stime.py misura                      walk-forward sul registro: errore mediano e quote entro ×1,5 / ×2 per metodo
  stime.py cancello "<messaggio>" [--ora HH:MM]  exit 1 se la partenza promette oltre 60 min senza pezzi, o oltre le 19
  stime.py --selftest

Il registro (APP_DATA_DIR/estimates/registro.jsonl) ha la riga della stima, che può nominare persone vere: resta sulla macchina, fuori
dal repo. Un turno interrotto da l'utente non conta: il suo tempo vero è tagliato.

Limiti noti (dal solo testo del transcript non si distinguono, e non si inseguono con euristiche):
  - la stessa etichetta ⏳ con una stima uguale o più corta di quella del lavoro aperto è letta come un residuo: una
    richiesta nuova che riusa «Verifica: 20 min» resta dentro il lavoro vecchio e la sua stima è persa;
  - richieste in fila senza ⏳, ciascuna dentro il tetto ATTESA_MAX_ORE di attese, restano nello stesso lavoro, attribuito
    alla prima stima;
  - un buco senza messaggi sotto SILENZIO_ORE conta come lavoro (un job di fondo lungo e un agente fermo sono uguali);
  - una domanda dell'agente si riconosce dal «?» finale: senza, la risposta dopo oltre ATTESA_MAX_ORE è una richiesta nuova;
  - «**Stima.** 1-2 ore» (il punto dentro il grassetto) è tagliato come la citazione «stima.** Codex ci lavora da 2 ore»;
  - due sessioni diverse con la stessa riga ⏳ e la stessa stima nello stesso minuto sono lette come una derivata.
"""
import fcntl
import json
import math
import os
import re
import sqlite3
import statistics
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

HOME = Path.home()
PROJ = Path(os.environ.get("STIME_PROJ", HOME / ".claude" / "projects"))
REG = Path(os.environ.get("STIME_REGISTRO", Path(os.environ.get("APP_DATA_DIR", HOME / ".topics")) / "estimates" / "registro.jsonl"))
VISTO = REG.with_name("ultimo-giro.json")
# Il DB del motore nativo di Topics (le chat e gli agenti della board): i loro turni non finiscono in
# nessun transcript di Claude Code. Si apre solo in sola lettura; se non c'è, la raccolta va avanti senza.
TOPICS_DB = Path(os.environ.get("STIME_TOPICS_DB", Path(os.environ.get("APP_DATA_DIR", HOME / ".topics")) / "topics.db"))
MIN_N = 8  # sotto, un tipo usa il fattore di tutti; sotto anche lì, nessuna correzione
VERSIONE = 3  # 1 = righe a turni (senza campo "v"), 2 = righe a lavori, 3 = lavori riletti senza i buchi di silenzio e senza i doppioni delle sessioni derivate
SISTEMA_TOPICS = re.compile(r"\s*(?:A sub-agent you spawned|\d+ sub-agents you spawned|Objective still open|Command `|"
                            r"Your previous turn on this task|Interrupted again|<system-reminder>|\[Topics\]|<card-outcome|"
                            r"LAST TURN on|Dalla regia della board|Sei stata spostata dalla app)")  # messaggi «user» che scrive il server, non l'utente
FERMO_ORE = 12  # un transcript fermo più di così chiude il lavoro
ATTESA_MAX_ORE = 2  # tetto della catena: le attese dell'utente a parole (non le risposte a una domanda) sommate oltre così = una richiesta nuova (anche senza ⏳), il lavoro vecchio è chiuso
SILENZIO_ORE = 6  # l'agente riparla dopo più di così senza che l'utente abbia scritto: quel buco non è lavoro (va in fermo_min)
TOOL_ATTESA_MIN = 30  # un tool_result che arriva dopo più di così, senza attività, è un permesso aspettato da l'utente
INTERATTIVI = ("AskUserQuestion", "ExitPlanMode")  # tool la cui risposta è sempre l'utente
LUNGHI = ("Agent", "Task", "TaskOutput", "Monitor", "Skill")  # tool che durano davvero a lungo: non sono un permesso
RAPPORTO_MIN, RAPPORTO_MAX = 0.05, 40  # vero/stima fuori da qui = stima letta male (una frequenza, una citazione)
CERCA_TESTI = 2  # una stima si cerca in tutti i messaggi di testo? No: ai primi CERCA_TESTI del turno, poi solo la riga ⏳
DAL_LAVORO = 10  # il walk-forward parte dal decimo lavoro
MIN_VALUTATI = 30  # sotto, il walk-forward non basta per giudicare una correzione: a occhio, «qui la correzione non aiuta»
SOGLIA_P = 0.05  # la stima a occhio è distorta se sta dentro o fuori dal vero più di metà delle volte, oltre il caso
MARGINE_MIN = 0.10  # una correzione si applica solo se toglie almeno questa quota dell'errore (in logaritmo) a «a occhio»: meno è rumore
METODI = ("a occhio", "per tipo", "fattore unico", "ultimi 30")

NUM = r"(\d+(?:[.,]\d+)?)"
DUR = re.compile(r"(?<![\w.,/])(?:~|≈|circa\s+)?" + NUM + r"(?:\s*[-–]\s*" + NUM + r")?\s*"
                 r"(minuti|minuto|min|ore|ora|h)(?![^\W\d_])(?:\s*e\s*mezz[ao]\b|\s*(\d{1,2})\b(?!\s*(?:€|\$|%)))?", re.I)
PAROLE = [(re.compile(p, re.I), m) for p, m in ((r"un quarto d['’]ora", 15), (r"mezz['’]?ora", 30), (r"un['’] ?ora e mezza", 90),
                                                (r"un['’] ?ora", 60), (r"un paio d['’]ore|un paio di ore", 120))]
# dove una sessione dice la sua stima: la riga ⏳, «stima …», «parto: …»
SEGNO = re.compile(r"(?m)^[ \t>*_]*⏳[^\n]*|\bstim[ae]\w*\b[^\n]{0,40}|\bparto\b[^\n]{0,120}", re.I)
CODICE = re.compile(r"```.*?```|`[^`\n]*`", re.S)
# una riga di avanzamento («ancora 20 min», «manca 1 test») non è una stima nuova
RESIDUO = re.compile(r"\bancora\b|\bmanc(?:a|ano|ava)\b|\brest(?:a|ano)\b|\brimang\w+|\bresidu\w*|\ba metà\b", re.I)
REMINDER = re.compile(r"<system-reminder>.*?</system-reminder>", re.S)
# testi che arrivano come messaggio utente ma non sono l'utente (comandi locali, altre sessioni, notifiche)
NON_UTENTE = ("<task-notification", "<scheduled-task", "Another Claude session sent a message", "<command-name>",
               "<local-command-", "Caveat: The messages below", "Stop hook feedback:", "Goal check-in:")
# i marchi nel campo blocks di una riga «user» che l'utente non ha scritto (MACHINE_ROW_KINDS di shared/prompt-number.ts,
# più il messaggio di un agente); GUARDIA è il turno chiesto da un hook di fine turno
MARCHI_MACCHINA = {"goal-nudge", "hook-nudge", "goal-stop", "dispatched-envelope", "machine-stop", "background-notice",
                   "process-exit", "subagent-result", "scheduled-job", "tool-budget-resume", "agent-message"}
GUARDIA = "hook-nudge"
FEEDBACK_HOOK = "Stop hook feedback:"  # come arriva la stessa guardia in un transcript di Claude Code
TIPI = [("verifica", r"verific|barra|\btest|suite|mutazion|controll"),
        ("rilascio", r"passaggio|deploy|rilasc|landing|\bmerge|commit|\bpush|pubblic|build"),
        ("ricerca", r"ricerc|stato dell['’]arte|indag|analisi|studio|misur|cerco"),
        ("cura", r"\bfix|cura|\bbug|ripar|sistem|correg|guasto"),
        ("costruzione", r"costru|scriv|implement|\bcrea|feature|pagina|\bui\b|design|strumento")]


FREQUENZA = re.compile(r"\b(?:ogni|every|each)\s+$", re.I)  # «ogni 2 minuti»: un ritmo di controllo, non una stima
FINE_FRASE = re.compile(r"[.!?]+(?=[\s*_)\]]|$)")


def minuti(testo):
    """La prima durata detta in un testo, in minuti; un intervallo vale il suo massimo (chi dice 20-30 promette 30).
    Una frequenza («ogni 2 minuti») non è una durata."""
    testo = testo or ""
    m = next((mm for mm in DUR.finditer(testo) if not FREQUENZA.search(testo[:mm.start()])), None)
    # a parità di posto vince la più lunga: «un'ora e mezza» non è «un'ora»
    parole = [(mm.start(), -len(mm.group(0)), v) for p, v in PAROLE for mm in [p.search(testo)]
              if mm and not FREQUENZA.search(testo[:mm.start()])]
    if parole and (not m or min(parole)[0] < m.start()):
        return float(min(parole)[2])
    if not m:
        return None
    n = float((m.group(2) or m.group(1)).replace(",", "."))
    ore = m.group(3).lower() in ("ore", "ora", "h")
    v = n * 60 if ore else n
    if ore and re.search(r"e\s*mezz", m.group(0), re.I):
        v += 30
    elif ore and m.group(4):
        v += float(m.group(4))
    return v if 0 < v <= 24 * 60 else None


def stima_in(testo):
    """(minuti, riga) della prima stima di un messaggio, fuori dal codice; None se non ce n'è. Fuori dalla riga ⏳ la
    stima è nella sua frase: «stima.** Codex ci lavora da 2 ore» è una citazione, non una durata detta. Fa eccezione
    «Parto: cosa. Stima 30 min.»: dopo il «parto» vale anche una frase che comincia con «stima»."""
    t = CODICE.sub(" ", testo or "")
    for s in SEGNO.finditer(t):
        riga = s.group(0)
        if "⏳" in riga:
            candidate = [(riga, riga)]
        else:
            frasi = FINE_FRASE.split(riga)
            candidate = [(frasi[0], frasi[0])] + [(f, riga) for f in frasi[1:] if re.match(r"\W*stim[ae]", f, re.I)]
        for frase, intera in candidate:
            v = minuti(frase)
            if v:
                return v, intera.strip(" >*_\t")[:160]
    return None


def tipo_di(riga):
    low = (riga or "").lower()
    return next((k for k, p in TIPI if re.search(p, low)), "altro")


def ts(s):
    if isinstance(s, (int, float)):  # gli eventi di Topics portano già i secondi
        return float(s)
    return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() if s else None


def testo_utente(d):
    m = (d.get("message") or {}).get("content")
    if isinstance(m, str):
        return m
    if isinstance(m, list):
        if any(isinstance(x, dict) and x.get("type") == "tool_result" for x in m):
            return None
        return " ".join(x.get("text", "") for x in m if isinstance(x, dict))
    return None


def turni(path, ora=None):
    """Le coppie (stima, tempo vero) di un transcript: per turno la prima stima, e la fine all'ultimo messaggio
    dell'agente prima della parola nuova di l'utente. Il turno ancora aperto (file mosso nelle ultime 2 ore) non conta."""
    ora = ora or time.time()
    out, aperta, ultimo, fine_file, sid = [], None, None, None, None
    with open(path, errors="replace") as fh:
        for line in fh:
            if '"type":"user"' not in line and '"type": "user"' not in line \
                    and '"type":"assistant"' not in line and '"type": "assistant"' not in line:
                continue
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if d.get("isSidechain"):
                continue
            t = ts(d.get("timestamp"))
            sid = sid or d.get("sessionId")
            fine_file = t or fine_file
            if d.get("type") == "user":
                tx = testo_utente(d)
                if tx is None or d.get("isMeta") or d.get("toolUseResult"):
                    continue
                if tx.startswith("[Request interrupted"):
                    if aperta:
                        aperta["interrotta"] = True
                    continue
                if d.get("turnOrigin") not in (None, "human") or tx.lstrip().startswith(("<task-notification", "<system-reminder")) \
                        and d.get("turnOrigin") != "human":
                    continue
                if d.get("turnOrigin") == "human" or d.get("turnOrigin") is None:
                    if aperta and ultimo and not aperta.get("interrotta"):
                        out.append(dict(aperta, t1=ultimo))
                    aperta = {"cercando": True}
                continue
            # assistente
            ultimo = t or ultimo
            if aperta is None or not aperta.get("cercando"):
                continue
            for c in (d.get("message") or {}).get("content") or []:
                if isinstance(c, dict) and c.get("type") == "text":
                    s = stima_in(c.get("text"))
                    if s and t:
                        aperta = {"t0": t, "stima_min": s[0], "riga": s[1], "tipo": tipo_di(s[1])}
                        break
    if aperta and aperta.get("t0") and ultimo and fine_file and ora - fine_file > 7200 and not aperta.get("interrotta"):
        out.append(dict(aperta, t1=ultimo))
    res = []
    for o in out:
        if not o.get("t0"):
            continue
        vero = (o["t1"] - o["t0"]) / 60
        if vero >= 1:
            res.append({"sid": sid, "t0": datetime.fromtimestamp(o["t0"]).isoformat(timespec="minutes"),
                        "stima_min": round(o["stima_min"], 1), "vero_min": round(vero, 1), "tipo": o["tipo"],
                        "riga": o["riga"]})
    return res


def chi_scrive(d, tx):
    """Cosa è un messaggio utente: 'interruzione', 'compattazione', 'guardia', 'umano' o None (tool result, meta, notifiche, comandi,
    promemoria di sistema). Si giudica dal testo oltre che da turnOrigin: il riassunto di una compattazione e i
    system-reminder arrivano anche con turnOrigin human, ma non li ha scritti l'utente."""
    if tx is None or d.get("toolUseResult"):
        return None
    if d.get("turnOrigin") == "guard" or REMINDER.sub(" ", tx).strip().startswith(FEEDBACK_HOOK):
        return "guardia"  # prima di isMeta: il feedback di un hook lo porta
    if d.get("isMeta"):
        return None
    resto = REMINDER.sub(" ", tx).strip()  # un messaggio vero può portarsi dietro un system-reminder: conta il testo che resta
    if resto.startswith("[Request interrupted"):
        return "interruzione"
    if resto.startswith("This session is being continued"):
        return "compattazione"
    if d.get("turnOrigin") not in (None, "human") or not resto or resto.startswith(NON_UTENTE):
        return None
    return "umano"


def etichetta(riga):
    """Il «Cosa» di una riga «⏳ Cosa: 30 min», normalizzato; None se la riga non ha quella forma."""
    m = re.match(r"\W*⏳\s*([^:\n]{1,60}):", riga or "")
    return re.sub(r"\W+", " ", m.group(1).lower()).strip() if m else None


def stima_nuova(testo, job=None, tardi=False):
    """La stima di un messaggio se apre un lavoro nuovo; None se è un avanzamento («ancora 20 min»), la stessa etichetta
    del lavoro aperto con una stima non più lunga della sua, o (se tardi) una riga senza ⏳: lontano dalla partenza una stima si riconosce solo dal marcatore."""
    s = stima_in(testo)
    if not s or RESIDUO.search(s[1]) or (tardi and "⏳" not in s[1]):
        return None
    if job and etichetta(s[1]) and etichetta(s[1]) == etichetta(job["riga"]) and s[0] <= job["stima_min"]:
        return None  # stessa etichetta e non più lunga: il residuo di quel lavoro. Più lunga = una richiesta nuova che riusa «Verifica»
    return s


def usi_tool(d):
    """(id, nome) dei tool_use di un messaggio dell'agente."""
    return [(c.get("id"), c.get("name")) for c in (d.get("message") or {}).get("content") or []
            if isinstance(c, dict) and c.get("type") == "tool_use"]


def risposte_tool(d):
    """Gli id dei tool_use a cui risponde un messaggio utente fatto di tool_result."""
    m = (d.get("message") or {}).get("content")
    return [x.get("tool_use_id") for x in m if isinstance(x, dict) and x.get("type") == "tool_result"] if isinstance(m, list) else []


def lavori_da(righe, ora=None):
    """I lavori di un transcript: dalla stima detta alla fine vera, attraverso i turni. Il lavoro si chiude con una stima
    nuova, con un silenzio oltre FERMO_ORE, con l'utente che scrive di nuovo dopo che le sue attese a parole hanno
    superato ATTESA_MAX_ORE in tutto (richiesta nuova senza ⏳: la catena ha un tetto), o a fine file (se il file è
    fermo da più di 2 ore). Tempo vero = somma dei tratti di lavoro (dalla stima, o dal messaggio umano che riprende,
    all'ultimo messaggio dell'agente prima del messaggio umano dopo); l'attesa fra un tratto e l'altro va in attesa_min.
    Anche una risposta di l'utente che arriva come tool_result (AskUserQuestion, un permesso) è attesa sua, non lavoro.
    Un buco oltre SILENZIO_ORE in cui non scrive nessuno (hook, notifiche, un task di fondo; anche fra il messaggio o la
    risposta di l'utente e la ripresa dell'agente) non è né lavoro né attesa di l'utente: va in fermo_min. Se l'agente
    chiude con una domanda («?»), la risposta di l'utente è attesa dello stesso lavoro a qualunque ora, fuori dal tetto. Un lavoro che finisce su un'interruzione di l'utente resta fuori (il suo tempo è
    tagliato); se dopo l'interruzione il lavoro riprende, non è tagliato. Un transcript sparito mentre si legge:
    nessun lavoro."""
    ora = ora or time.time()
    out, job, cerca, prev, fine_file, sid, testi, usi = [], None, False, None, None, None, 0, {}

    aperti, risposto = 0, False  # messaggi dell'utente della richiesta in corso

    def chiudi(j):
        j["tot"] += max(0.0, j["ultimo"] - j["tratto0"])  # il tratto aperto si somma solo se l'agente ha parlato
        vero = j["tot"] / 60
        if vero >= 1 and not j["interrotta"]:
            out.append({"v": VERSIONE, "sid": sid, "t0": datetime.fromtimestamp(j["t0"]).isoformat(timespec="minutes"),
                        "stima_min": round(j["stima_min"], 1), "vero_min": round(vero, 1),
                        "attesa_min": round(j["attesa"] / 60, 1), "fermo_min": round(j["fermo"] / 60, 1),
                        "messaggi": j["messaggi"], "guardie": j["guardie"],
                        "turni": j["turni"], "tipo": j["tipo"], "riga": j["riga"]})

    def pausa_dell_utente(j, t, da_umano):
        """Il tratto finisce qui; l'attesa si somma quando l'agente riprende."""
        j["tot"] += max(0.0, j["ultimo"] - j["tratto0"])
        j["pausa"], j["da_umano"] = t - j["ultimo"], da_umano
        j["tratto0"] = t
    for d in righe:
        t = ts(d.get("timestamp"))
        if d.get("isSidechain"):
            if job and t and job["pausa"] is None:
                job["ultimo"] = max(job["ultimo"], t)  # un sotto-agente che lavora è lavoro del lavoro
            continue
        sid = sid or d.get("sessionId")
        if t and prev and t - prev > FERMO_ORE * 3600 and job:
            chiudi(job)
            job, cerca = None, False
        prev = t or prev
        fine_file = t or fine_file
        if d.get("type") == "user":
            chi = chi_scrive(d, testo_utente(d))
            if chi == "interruzione":
                if job:
                    job["interrotta"] = True
            elif chi == "guardia":
                if job and t:
                    job["guardie"] += 1
                    if job["pausa"] is None and d.get("turnOrigin") == "guard":  # nel DB di Topics, nessuno aspettava: il buco prima della guardia è fermo, non attesa né lavoro
                        job["tot"] += max(0.0, job["ultimo"] - job["tratto0"])
                        job["fermo"] += max(0.0, t - job["ultimo"])
                        job["tratto0"] = job["ultimo"] = t
            elif chi == "compattazione":
                cerca = False  # la riga di stato dopo una compattazione riprende il lavoro, non ne apre uno
            elif chi == "umano":
                risposta = bool(job and job["domanda"])  # l'agente aveva chiesto: questo messaggio risponde, non apre una richiesta
                if job:
                    job["domanda"] = False
                if job and t and not risposta and job["catena"] + (t - job["ultimo"] if job["pausa"] is None else 0) > ATTESA_MAX_ORE * 3600:
                    chiudi(job)  # la catena di attese ha passato il tetto: la richiesta di adesso è un'altra, anche senza ⏳
                    job = None
                cerca, testi = True, 0
                scritto = 0 if d.get("macchina") else 1
                aperti, risposto = (0 if risposto else aperti) + scritto, False
                if job and t:
                    job["prima"] = (job["attesa"], job["turni"], job["ultimo"], job["catena"], job["messaggi"]) \
                        if job["pausa"] is None else None  # per annullare se la risposta apre un lavoro
                    job["messaggi"] += scritto
                    pausa_dell_utente(job, t, not risposta)
            elif job and t and (ids := risposte_tool(d)):
                nomi = [usi.get(i, "") for i in ids]
                if any(n in INTERATTIVI for n in nomi) or \
                        (t - job["ultimo"] > TOOL_ATTESA_MIN * 60 and not any(n in LUNGHI for n in nomi)):
                    if job["pausa"] is None:  # l'utente ha risposto a una domanda o a un permesso: attesa sua
                        job["prima"] = None
                        pausa_dell_utente(job, t, False)
                elif job["pausa"] is None:
                    job["ultimo"] = max(job["ultimo"], t)  # il tool ha lavorato fino a qui
            continue
        if not t:
            continue
        risposto = True
        usi.update({i: n for i, n in usi_tool(d)})
        nuova = None
        if cerca:
            ha_testo = False
            for c in (d.get("message") or {}).get("content") or []:
                if isinstance(c, dict) and c.get("type") == "text":
                    if not ha_testo:
                        testi += 1
                    ha_testo = True
                    nuova = nuova or stima_nuova(c.get("text"), job, tardi=testi > CERCA_TESTI)
        if nuova:
            if job:
                if testi <= CERCA_TESTI and job.get("prima"):  # il lavoro fra la richiesta e il suo ⏳ non è del vecchio
                    job["attesa"], job["turni"], job["ultimo"], job["catena"], job["messaggi"] = job["prima"]
                    job["tratto0"], job["pausa"] = job["ultimo"], None
                chiudi(job)
            job = {"t0": t, "stima_min": nuova[0], "riga": nuova[1], "tipo": tipo_di(nuova[1]), "tot": 0.0,
                   "attesa": 0.0, "fermo": 0.0, "catena": 0.0, "tratto0": t, "ultimo": t, "turni": 1,
                   "interrotta": False, "pausa": None, "da_umano": False, "prima": None, "domanda": False,
                   "messaggi": aperti if testi <= CERCA_TESTI else 0, "guardie": 0}
            cerca = False
            continue
        if job:
            if job["pausa"] is not None:  # prima parola dell'agente dopo l'utente: l'attesa è finita
                job["attesa"] += job["pausa"]
                job["catena"] += job["pausa"] if job["da_umano"] else 0
                job["pausa"] = None
                job["turni"] += 1
                if t - job["tratto0"] > SILENZIO_ORE * 3600:  # l'agente risponde dopo ore, senza che scriva nessuno: buco fermo
                    job["fermo"] += t - job["tratto0"]
                    job["tratto0"] = t
            elif t - job["ultimo"] > SILENZIO_ORE * 3600:  # nessuno ha scritto per ore: tempo fermo, non lavoro
                job["tot"] += max(0.0, job["ultimo"] - job["tratto0"])
                job["fermo"] += t - job["ultimo"]
                job["tratto0"] = t
            job["ultimo"] = t
            job["interrotta"] = False
            detti = [c.get("text") or "" for c in (d.get("message") or {}).get("content") or []
                     if isinstance(c, dict) and c.get("type") == "text"]
            if detti:  # l'ultima cosa che l'agente ha scritto è una domanda: la risposta di l'utente è attesa, anche dopo ore
                job["domanda"] = detti[-1].rstrip(" \t\n*_`)\"»").endswith("?")
    if job and fine_file and ora - fine_file > 7200:
        chiudi(job)
    return out


def righe_file(path):
    """Le righe user/assistant di un transcript di Claude Code, già lette come dizionari (le altre si saltano subito)."""
    with open(path, errors="replace") as fh:
        for line in fh:
            if '"type":"user"' not in line and '"type": "user"' not in line \
                    and '"type":"assistant"' not in line and '"type": "assistant"' not in line:
                continue
            try:
                yield json.loads(line)
            except ValueError:
                continue


def lavori(path, ora=None):
    """I lavori di un transcript di Claude Code (vedi lavori_da). Un transcript sparito mentre si legge: nessun lavoro."""
    try:
        return lavori_da(righe_file(path), ora)
    except OSError:
        return []


def marchi_macchina(blocks):
    """I marchi di macchina di una riga «user» (blocks come testo JSON: una riga marchiata non è mai compressa). Un
    marchio byPerson è la copia che l'utente ha rimandato a mano: è suo."""
    try:
        v = json.loads(blocks) if isinstance(blocks, str) else []
    except ValueError:
        return set()
    return {b.get("kind") for b in v if isinstance(b, dict) and not b.get("byPerson")} & MARCHI_MACCHINA if isinstance(v, list) else set()


def eventi_topics(righe, sid):
    """Le righe di un topic di Topics (role, timestamp ISO, testo, end_reason, latency_ms, blocks, in ordine di sort_order) come
    gli eventi di un transcript di Claude Code, per riusare lavori_da: stessa logica, stessi tetti.
    A differenza del transcript, una riga dell'agente è un TURNO intero: il suo timestamp è l'inizio e il tempo speso sta
    in latency_ms. Si emette quindi un evento all'inizio, con il testo (dove si cerca la stima), e uno vuoto alla fine
    (t + latency), che sposta «l'ultimo messaggio dell'agente». I messaggi del server (sotto-agente finito, comando
    finito, obiettivo ancora aperto, ripresa dopo un riavvio) non sono l'utente: non aprono un lavoro e non sono attesa.
    Un turno fermato (end_reason stopped) è una interruzione di l'utente. I tempi non tornano mai indietro: un messaggio
    accodato durante un turno porta il timestamp di quando è arrivato, che può cadere prima della fine del turno prima."""
    ultimo = 0.0
    for role, quando, testo, fine, latency, *blocks in righe:
        t = ts(quando) if quando else None
        if t is None:
            continue
        t = max(t, ultimo)
        ultimo = t
        if role == "user":
            sistema = SISTEMA_TOPICS.match(REMINDER.sub(" ", testo or "")) or not (testo or "").strip()
            marchi = marchi_macchina(blocks[0] if blocks else None)
            origine = "guard" if GUARDIA in marchi else "system" if sistema else "human"
            yield {"type": "user", "timestamp": t, "sessionId": sid, "turnOrigin": origine, "macchina": bool(marchi),
                   "message": {"role": "user", "content": testo or ""}}
            continue
        yield {"type": "assistant", "timestamp": t, "sessionId": sid,
               "message": {"role": "assistant", "content": [{"type": "text", "text": testo}] if testo else []}}
        if latency and latency > 0:
            ultimo = t + latency / 1000
            yield {"type": "assistant", "timestamp": ultimo, "sessionId": sid, "message": {"role": "assistant", "content": []}}
        if fine == "stopped":
            yield {"type": "user", "timestamp": ultimo, "sessionId": sid, "turnOrigin": "system",
                   "message": {"role": "user", "content": "[Request interrupted by user]"}}


def lavori_topics(dal, ora=None):
    """I lavori dei topic di Topics con messaggi dal timestamp `dal` (secondi): per ognuno si rilegge l'intero topic (come
    un transcript cambiato), così un lavoro iniziato prima di `dal` si chiude intero. Il lavoro porta come sid l'id del
    topic. DB aperto solo in sola lettura (mai una scrittura, mai un checkpoint del WAL); se manca o è bloccato oltre 5 s,
    nessun lavoro. Stessa chiave (sid, t0) dei transcript: riletto, un lavoro si sostituisce e non si raddoppia."""
    out = []
    try:
        con = sqlite3.connect(f"file:{quote(str(TOPICS_DB))}?mode=ro", uri=True, timeout=5)
    except sqlite3.Error:
        return out
    try:
        con.execute("PRAGMA query_only = 1")
        da = datetime.fromtimestamp(dal, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        topic = con.execute("SELECT m.session_key, t.id FROM (SELECT DISTINCT session_key FROM messages WHERE timestamp >= ?) m "
                            "LEFT JOIN topics t ON t.session_key = m.session_key", (da,)).fetchall()
        for chiave, tid in topic:
            righe = con.execute("SELECT role, timestamp, CASE role WHEN 'user' THEN substr(content, 1, 400) ELSE content END, "
                                "end_reason, latency_ms, CASE WHEN role = 'user' AND typeof(blocks) = 'text' THEN blocks END FROM messages WHERE session_key = ? AND branch_index = 0 "
                                "ORDER BY sort_order, timestamp", (chiave,)).fetchall()
            out += lavori_da(eventi_topics(righe, tid or chiave), ora)
    except sqlite3.Error:
        return out
    finally:
        con.close()
    return out


def versione_ok(righe):
    return all(r.get("v") == VERSIONE for r in righe)


def leggi_righe():
    if not REG.exists():
        return []
    return [json.loads(x) for x in REG.read_text().splitlines() if x.strip()]


def leggi_registro():
    """Solo le righe del formato corrente: quelle a turni non si mescolano con i lavori."""
    return sorted((r for r in leggi_righe() if r.get("v") == VERSIONE), key=lambda e: e.get("t0", ""))


def da_ricostruire():
    """Vero se il registro o l'ultimo giro portano un formato diverso da VERSIONE: la raccolta riparte da zero."""
    try:
        giro = json.loads(VISTO.read_text()) if VISTO.exists() else {}
    except ValueError:
        giro = {}
    return not versione_ok(leggi_righe()) or (VISTO.exists() and giro.get("v") != VERSIONE)


def mtime_di(p):
    """L'mtime di un transcript, o None se è sparito (i file vivi si cancellano e si ruotano mentre si legge)."""
    try:
        return p.stat().st_mtime
    except OSError:
        return None


def scrivi_registro(reg):
    """Scrive il registro con un file temporaneo solo di questo processo e lo scambia: due raccolte insieme non si
    pestano il .tmp. Se lo scambio fallisce perché il temporaneo è sparito, riscrive una volta."""
    REG.parent.mkdir(parents=True, exist_ok=True)
    tmp = REG.with_name(f"{REG.name}.{os.getpid()}.tmp")
    testo = "".join(json.dumps(e, ensure_ascii=False) + "\n" for e in sorted(reg.values(), key=lambda e: e.get("t0", "")))
    for tentativo in (1, 2):
        tmp.write_text(testo)
        try:
            os.replace(tmp, REG)
            return
        except FileNotFoundError:
            if tentativo == 2:
                raise


def senza_derivate(reg):
    """Un fork o un resume riporta la cronologia del transcript d'origine sotto un altro sessionId: lo stesso lavoro
    (stessa partenza, stessa riga, stessa stima) compare due volte. Se ne tiene una riga sola: la più lunga, a parità
    il sid minore (l'esito non dipende dall'ordine dei file)."""
    scelte = {}
    for k, e in reg.items():
        c = (e["t0"], e["riga"], e["stima_min"])
        if c not in scelte or (-e["vero_min"], str(e["sid"])) < (-reg[scelte[c]]["vero_min"], str(reg[scelte[c]]["sid"])):
            scelte[c] = k
    return {k: reg[k] for k in scelte.values()}


def letto_topics():
    """Vero se l'ultimo giro ha già letto il DB di Topics: da lì in poi si legge solo ciò che è nuovo."""
    try:
        return bool(json.loads(VISTO.read_text()).get("topics")) if VISTO.exists() else False
    except ValueError:
        return False


def raccogli(giorni=30, ora=None):
    """(nuove, nel registro, transcript guardati, con una stima, lavori letti da Topics), o None se un'altra raccolta è già in corso (la
    correzione ne lancia una in background a ogni chiamata finché il registro è stantio: una alla volta)."""
    ora = ora or time.time()
    REG.parent.mkdir(parents=True, exist_ok=True)
    with open(REG.with_name("raccogli.lock"), "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return None
        da_zero = da_ricostruire()
        prima = 0 if da_zero else json.loads(VISTO.read_text()).get("ora", 0) if VISTO.exists() else 0
        dal = max(ora - giorni * 86400, prima - 86400)  # un giorno di margine: un lavoro chiuso dopo l'ultimo giro
        files = [p for p in PROJ.glob("*/*.jsonl") if (mt := mtime_di(p)) is not None and mt >= dal]
        con = []
        for i in range(0, len(files), 200):  # solo i file con una stima: grep è più svelto di json su GB di transcript
            r = subprocess.run(["/usr/bin/grep", "-l", "-E", "⏳|[Ss]tim[ae]|[Pp]arto"] + [str(f) for f in files[i:i + 200]],
                               capture_output=True, text=True)
            con += [Path(x) for x in r.stdout.splitlines() if x]
        reg = {} if da_zero else {(e["sid"], e["t0"]): e for e in leggi_registro()}
        prima_chiavi = set(reg)
        for f in con:
            for e in lavori(f, ora):
                reg[(e["sid"], e["t0"])] = e
        # i turni del motore nativo di Topics, solo i topic con messaggi nuovi; il primo giro che lo legge guarda tutta la finestra
        da_topics = lavori_topics(dal if not da_zero and letto_topics() else ora - giorni * 86400, ora)
        for e in da_topics:
            reg[(e["sid"], e["t0"])] = e
        reg = senza_derivate(reg)
        nuove = len(set(reg) - prima_chiavi)
        scrivi_registro(reg)
        VISTO.write_text(json.dumps({"ora": ora, "v": VERSIONE, "topics": TOPICS_DB.exists()}))
        return nuove, len(reg), len(files), len(con), len(da_topics)


def plausibile(e):
    """Il rapporto vero/stima sta in RAPPORTO_MIN..RAPPORTO_MAX; fuori è una stima letta male, non un lavoro andato male."""
    return e["stima_min"] > 0 and e["vero_min"] > 0 and RAPPORTO_MIN <= e["vero_min"] / e["stima_min"] <= RAPPORTO_MAX


def rapporti(reg, tipo=None):
    return sorted(e["vero_min"] / e["stima_min"] for e in reg if plausibile(e) and (tipo is None or e["tipo"] == tipo))


def p80(xs):
    return xs[max(0, math.ceil(0.8 * len(xs)) - 1)] if xs else None


def fattore(reg, tipo=None):
    """(mediana, p80, n, su cosa): del tipo se ha almeno MIN_N lavori, se no di tutti; None se pochi anche lì."""
    for t in ([tipo] if tipo else []) + [None]:
        xs = rapporti(reg, t)
        if len(xs) >= MIN_N:
            return statistics.median(xs), p80(xs), len(xs), t or "tutti"
    return None


def durata(m):
    m = int(round(m))
    if m < 60:
        return f"{m} min"
    h, r = divmod(m, 60)
    return f"{h} h" + (f" {r:02d}" if r else "")


def fattore_di(metodo, prima, tipo=None):
    """(mediana, p80, n, su cosa) del metodo sui lavori precedenti; None se il metodo non corregge (o i dati sono pochi)."""
    if metodo == "per tipo":
        return fattore(prima, tipo)
    if metodo == "fattore unico":
        return fattore(prima, None)
    if metodo == "ultimi 30":
        xs = rapporti(prima[-30:])
        return (statistics.median(xs), p80(xs), len(xs), "ultimi 30") if len(xs) >= MIN_N else None
    return None


def inizio_fine(e):
    """(partenza, fine vera) di un lavoro in secondi: la fine è la partenza più il tempo di lavoro, le attese e i buchi fermi."""
    t0 = datetime.fromisoformat(e["t0"]).timestamp()
    return t0, t0 + (e["vero_min"] + e.get("attesa_min", 0) + e.get("fermo_min", 0)) * 60


def walk_forward(reg):
    """Per ogni metodo, gli errori |ln(vero/stima corretta)| sui lavori dal decimo in poi, ordinati per t0: il fattore di
    ognuno si calcola solo coi lavori precedenti che erano già finiti alla sua partenza (le sessioni vanno in
    parallelo e un lavoro dura ore: il suo vero/stima prima della fine non lo conosce nessuno)."""
    reg = sorted(reg, key=lambda e: e.get("t0", ""))
    tempi = [inizio_fine(e) for e in reg]
    errori = {m: [] for m in METODI}
    for i in range(DAL_LAVORO - 1, len(reg)):
        e = reg[i]
        if not plausibile(e):  # stessa soglia dei fattori: un rapporto da 436 non giudica nessun metodo
            continue
        prima = [p for p, tp in zip(reg[:i], tempi[:i]) if tp[1] <= tempi[i][0]]
        for m in METODI:
            f = fattore_di(m, prima, e["tipo"])
            errori[m].append(abs(math.log(e["vero_min"] / (e["stima_min"] * (f[0] if f else 1)))))
    return errori


def copertura(reg, metodo):
    """Fuori campione, come il walk-forward: la quota di lavori col vero entro la stima corretta (atteso ~50%) e entro
    il p80 (atteso ~80%). Dice se la fascia che si dà è onesta, non solo se la mediana sbaglia meno (06/11: 55% e 81%)."""
    reg = sorted(reg, key=lambda e: e.get("t0", ""))
    tempi = [inizio_fine(e) for e in reg]
    med = alto = n = 0
    for i in range(DAL_LAVORO - 1, len(reg)):
        e = reg[i]
        if not plausibile(e):
            continue
        prima = [p for p, tp in zip(reg[:i], tempi[:i]) if tp[1] <= tempi[i][0]]
        f = fattore_di(metodo, prima, e["tipo"])
        if not f:
            continue
        n += 1
        med += e["vero_min"] <= e["stima_min"] * f[0] + 1e-9
        alto += e["vero_min"] <= e["stima_min"] * f[1] + 1e-9
    return (med / n, alto / n) if n else None


def errore_mediano(xs):
    return math.exp(statistics.median(xs)) if xs else None


def quota(xs, entro):
    return sum(x <= math.log(entro) + 1e-9 for x in xs) / len(xs) if xs else None


def x(v, w=None):
    """L'errore come «×2,6»; confrontato con w (stesso formato) passa a due decimali se a uno sarebbero uguali."""
    d = 2 if w is not None and f"{v:.1f}" == f"{w:.1f}" else 1
    return f"×{v:.{d}f}".replace(".", ",")


def tabella_misura(reg):
    err = walk_forward(reg)
    n = len(err["a occhio"])
    if not n:
        return f"dati pochi: il walk-forward parte dal {DAL_LAVORO}° lavoro, nel registro ce ne sono {len(reg)}"
    fuori = sum(not plausibile(e) for e in reg)
    righe = [f"walk-forward su {n} lavori (dal {DAL_LAVORO}° di {len(reg)}, ordinati per partenza"
             + (f"; {fuori} con rapporto fuori {RAPPORTO_MIN}-{RAPPORTO_MAX} esclusi".replace(".", ",") if fuori else "") + ")",
             f"{'metodo':14} {'errore mediano':>15} {'entro ×1,5':>11} {'entro ×2':>9}"]
    for m in METODI:
        e = err[m]
        righe.append(f"{m:14} {errore_mediano(e):>14.2f}× {quota(e, 1.5):>10.0%} {quota(e, 2):>9.0%}".replace(".", ","))
    ok, miglior, med, n_, tolta = giudizio(reg, tutti=True)
    righe.append("verdetto: " + (non_aiuta(n_, miglior, med, tolta) if not ok else
                                 (f"{miglior} riduce l'errore di {tolta:.1%} (soglia {MARGINE_MIN:.0%}): la correzione si applica"
                                  if tolta >= MARGINE_MIN - 1e-9 else
                                  f"{miglior} riduce l'errore di {tolta:.1%}, sotto la soglia del {MARGINE_MIN:.0%}, ma la stima a occhio "
                                  f"sbaglia sempre dalla stessa parte (dentro {distorsione(reg)[0]} su {distorsione(reg)[1]}, "
                                  f"p = {distorsione(reg)[2]:.3f}): la correzione si applica").replace(".", ",")
                                 + (" (col tipo: correggi \"<stima>\" <tipo>)" if miglior == "per tipo" else "")))
    c = copertura(reg, miglior) if ok else None
    if c:
        righe.append(f"copertura fuori campione con {miglior}: entro la stima corretta {c[0]:.0%} (atteso 50%), "
                     f"entro il p80 {c[1]:.0%} (atteso 80%)")
    return "\n".join(righe)


def metodi_applicabili(reg, tipo):
    """I metodi che per QUESTA richiesta correggono davvero: «per tipo» solo se il tipo ha abbastanza lavori suoi
    (senza tipo, o con un tipo sconosciuto, ricadrebbe sul fattore unico con l'etichetta sbagliata)."""
    f = fattore(reg, tipo) if tipo else None
    return (["per tipo"] if f and f[3] == tipo else []) + ["fattore unico", "ultimi 30"]


def distorsione(reg):
    """(dentro, lavori, p) della stima a occhio sui lavori del walk-forward: quante volte il vero sta dentro la stima, e la
    binomiale esatta a due code contro metà e metà. Un p piccolo vuol dire che sbaglia sempre dalla stessa parte: allora
    correggerla toglie un errore fisso anche quando la dispersione resta, e il verdetto non salta per un lavoro in più."""
    reg = sorted(reg, key=lambda e: e.get("t0", ""))
    xs = [e["vero_min"] <= e["stima_min"] for e in reg[DAL_LAVORO - 1:] if plausibile(e)]
    n, k = len(xs), sum(xs)
    if not n:
        return 0, 0, 1.0
    return k, n, sum(math.comb(n, i) for i in range(n + 1) if math.comb(n, i) <= math.comb(n, k)) / 2 ** n


def giudizio(reg, tipo=None, tutti=False):
    """Il giudizio del walk-forward, lo stesso per «misura» e per «correggi»: (si applica, metodo migliore, errori mediani,
    lavori valutati, quota di errore tolta a «a occhio», in logaritmo). Si applica solo con almeno MIN_VALUTATI lavori
    valutati e MARGINE_MIN di errore in meno; tutti = anche «per tipo», senza chiedere che il tipo sia noto."""
    err = walk_forward(reg)
    n = len(err["a occhio"])
    if n < MIN_VALUTATI:
        return False, None, {}, n, 0.0
    med = {m: errore_mediano(err[m]) for m in METODI}
    miglior = min(METODI[1:] if tutti else metodi_applicabili(reg, tipo), key=med.get)
    base = math.log(med["a occhio"])
    tolta = 1 - math.log(med[miglior]) / base if base > 1e-9 else 0.0
    applica = tolta >= MARGINE_MIN - 1e-9 or (tolta > 1e-9 and distorsione(reg)[2] < SOGLIA_P)
    return applica, miglior, med, n, tolta


def non_aiuta(n, miglior, med, tolta):
    """Perché la correzione non si applica: pochi lavori valutati, o un vantaggio dentro il rumore."""
    if n < MIN_VALUTATI:
        return f"qui la correzione non aiuta: dati pochi, {n} lavori valutati su {MIN_VALUTATI} necessari"
    return (f"qui la correzione non aiuta, errore {x(med['a occhio'], med[miglior])} a occhio contro {x(med[miglior], med['a occhio'])}"
            f" con {miglior} (serve almeno il {MARGINE_MIN:.0%} di errore in meno su {MIN_VALUTATI} lavori, qui {tolta:+.1%})".replace(".", ","))


def correggi(testo, tipo=None, reg=None):
    v = minuti(testo)
    if not v:
        return None, f"non leggo una durata in «{testo}»"
    reg = sorted(reg if reg is not None else leggi_registro(), key=lambda e: e.get("t0", ""))
    ok, miglior, med, n, tolta = giudizio(reg, tipo)
    if not ok:
        return v, f"{durata(v)} a occhio: " + non_aiuta(n, miglior, med, tolta)
    m_, alto, n_f, su = fattore_di(miglior, reg, tipo)
    giusta = v * m_
    return giusta, (f"{durata(v)} → {durata(giusta)} (p80 {durata(v * alto)}), su {n_f} lavori"
                    + ("" if su in ("tutti", "ultimi 30") else f" di {su}")
                    + f", {miglior}: errore {x(med[miglior], med['a occhio'])} contro {x(med['a occhio'], med[miglior])} a occhio")


def stantio(ore=12):
    return not VISTO.exists() or da_ricostruire() or time.time() - json.loads(VISTO.read_text()).get("ora", 0) > ore * 3600


def selftest():
    male = []

    def deve(c, msg):
        if not c:
            male.append(msg)
    for t, att in (("⏳ Barra: 30 min", 30), ("stima 2 ore", 120), ("~45 min", 45), ("1h30", 90), ("1 h 20", 80), ("20-30 min", 30),
                   ("mezz'ora", 30), ("un'ora e mezza", 90), ("2,5 ore", 150), ("un paio d'ore", 120), ("3 mesi", None),
                   ("costa 20 €", None), ("2 ore e mezza", 150), ("90 min", 90)):
        deve(minuti(t) == att, f"minuti({t!r}) = {minuti(t)}, atteso {att}")
    deve(stima_in("Fatto.\n```\nstima 3 ore\n```\nniente") is None, "una stima dentro un blocco di codice non conta")
    deve(tipo_di("⏳ Barra della cura: 30 min") == "verifica" and tipo_di("⏳ Passaggio: 10 min") == "rilascio", "tipi")
    d = Path(tempfile.mkdtemp(prefix="stime-test-"))
    try:
        p = d / "proj" / "s1.jsonl"
        p.parent.mkdir(parents=True)

        def u(t, testo, **k):
            return json.dumps({"type": "user", "timestamp": t, "sessionId": "s1", "turnOrigin": "human",
                               "message": {"role": "user", "content": testo}, **k})

        def a(t, testo):
            return json.dumps({"type": "assistant", "timestamp": t, "sessionId": "s1",
                               "message": {"content": [{"type": "text", "text": testo}]}})
        righe = [u("2026-10-01T10:00:00Z", "fai la cosa"), a("2026-10-01T10:01:00Z", "⏳ Barra: 30 min"),
                 a("2026-10-01T10:20:00Z", "⏳ Barra: a metà, 15 min"), a("2026-10-01T10:46:00Z", "Fatto."),
                 u("2026-10-01T11:00:00Z", "altro"), a("2026-10-01T11:01:00Z", "stima 1 ora"),
                 a("2026-10-01T11:10:00Z", "..."), json.dumps({"type": "user", "timestamp": "2026-10-01T11:11:00Z",
                                                               "message": {"content": "[Request interrupted by user]"}}),
                 u("2026-10-01T11:12:00Z", "ancora"), a("2026-10-01T11:13:00Z", "⏳ Ricerca: 10 min"),
                 json.dumps({"type": "user", "timestamp": "2026-10-01T11:20:00Z", "turnOrigin": "task_notification",
                             "message": {"content": "<task-notification>x</task-notification>"}}),
                 a("2026-10-01T11:43:00Z", "Fatto anche questo.")]
        p.write_text("\n".join(righe) + "\n")
        tt = turni(p, ora=ts("2026-10-02T00:00:00Z"))
        deve([(e["stima_min"], e["vero_min"], e["tipo"]) for e in tt] == [(30, 45, "verifica"), (10, 30, "ricerca")],
             f"turni: prima stima del turno, fine all'ultimo messaggio, l'interrotto fuori, la notifica non chiude: {tt}")
        aperto = turni(p, ora=ts("2026-10-01T12:00:00Z"))
        deve(len(aperto) == 1, f"il turno ancora aperto non conta: {aperto}")
        reg = [{"t0": f"2026-10-01T{i:02d}:00", "stima_min": 10, "vero_min": 10 * r, "tipo": "verifica" if i % 2 else "cura"} for i, r in
               enumerate((1, 1.5, 2, 2, 3, 1.2, 0.8, 2.5, 1.5, 4))]
        med, alto, n, su = fattore(reg)
        deve(n == 10 and su == "tutti" and med == 1.75 and alto == 2.5, f"fattore di tutti: {fattore(reg)}")
        deve(fattore(reg, "verifica")[3] == "tutti", "sotto 8 lavori un tipo usa il fattore di tutti")
        v, msg = correggi("30 min", reg=reg)
        deve(v == 30 and "non aiuta" in msg and "1 lavori valutati su 30" in msg, f"correggi con 10 lavori non corregge: {msg}")
        v, msg = correggi("30 min", reg=[])
        deve(v == 30 and "non aiuta" in msg and "dati pochi" in msg, f"correggi senza dati: {msg}")
    finally:
        import shutil
        shutil.rmtree(d, ignore_errors=True)
    # lavori: un lavoro che attraversa due turni, con una domanda ad l'utente in mezzo
    d2 = Path(tempfile.mkdtemp(prefix="stime-test-"))
    d2x = Path(tempfile.mkdtemp(prefix="stime-test-"))  # i casi dei verificatori, fuori da d2 (che la raccolta del test conta)
    try:
        def scrivi(nome, righe):
            q = d2 / "proj" / nome
            q.parent.mkdir(parents=True, exist_ok=True)
            q.write_text("\n".join(righe) + "\n")
            return q

        def uu(t, testo, sid="s2"):
            return json.dumps({"type": "user", "timestamp": t, "sessionId": sid, "turnOrigin": "human",
                               "message": {"role": "user", "content": testo}}, ensure_ascii=False)

        def aa(t, testo, sid="s2"):
            return json.dumps({"type": "assistant", "timestamp": t, "sessionId": sid,
                               "message": {"content": [{"type": "text", "text": testo}]}}, ensure_ascii=False)
        fine = ts("2026-10-03T00:00:00Z")
        # (a) 10 min di lavoro, domanda, 90 min di attesa, 21 min di lavoro: vero 31, attesa 90
        qa = scrivi("a.jsonl", [uu("2026-10-01T10:00:00Z", "fai"), aa("2026-10-01T10:01:00Z", "⏳ Cosa: 30 min"),
                                aa("2026-10-01T10:11:00Z", "Quale scegli?"), uu("2026-10-01T11:41:00Z", "la prima"),
                                aa("2026-10-01T11:42:00Z", "ok, procedo"), aa("2026-10-01T12:02:00Z", "Fatto.")])
        la = lavori(qa, ora=fine)
        deve(len(la) == 1 and la[0]["vero_min"] == 31 and la[0]["attesa_min"] == 90 and la[0]["turni"] == 2
             and la[0]["v"] == VERSIONE and la[0]["stima_min"] == 30, f"lavoro su due turni: tempo vero = solo i tratti di lavoro: {la}")
        # (b) una stima nuova chiude il lavoro prima: il primo finisce all'ultimo messaggio prima del turno nuovo
        qb = scrivi("b.jsonl", [uu("2026-10-01T10:00:00Z", "fai", "s3"), aa("2026-10-01T10:01:00Z", "⏳ A: 30 min", "s3"),
                                aa("2026-10-01T10:25:00Z", "Domanda?", "s3"), uu("2026-10-01T10:40:00Z", "vai", "s3"),
                                aa("2026-10-01T10:50:00Z", "Fatto A.", "s3"), uu("2026-10-01T11:00:00Z", "ora B", "s3"),
                                aa("2026-10-01T11:01:00Z", "⏳ B: 20 min", "s3"), aa("2026-10-01T11:21:00Z", "Fatto B.", "s3")])
        lb = lavori(qb, ora=fine)
        deve([(e["stima_min"], e["vero_min"], e["attesa_min"]) for e in lb] == [(30, 34, 15), (20, 20, 0)],
             f"una stima nuova chiude il lavoro prima: {[(e['stima_min'], e['vero_min'], e['attesa_min']) for e in lb]}")
        # il silenzio oltre 12 ore chiude, l'interrotto resta fuori, l'aperto (file mosso da meno di 2 ore) non conta
        qf = scrivi("f.jsonl", [uu("2026-10-01T10:00:00Z", "fai", "s4"), aa("2026-10-01T10:01:00Z", "⏳ F: 30 min", "s4"),
                                aa("2026-10-01T10:21:00Z", "Domanda?", "s4"), uu("2026-10-02T10:00:00Z", "eccomi", "s4"),
                                aa("2026-10-02T10:05:00Z", "ok", "s4")])
        deve([(e["vero_min"], e["attesa_min"]) for e in lavori(qf, ora=fine)] == [(20, 0)], "oltre 12 ore di silenzio il lavoro è chiuso")
        qi = scrivi("i.jsonl", [uu("2026-10-01T10:00:00Z", "fai", "s5"), aa("2026-10-01T10:01:00Z", "⏳ A: 30 min", "s5"),
                                aa("2026-10-01T10:21:00Z", "Domanda?", "s5"),
                                json.dumps({"type": "user", "timestamp": "2026-10-01T10:22:00Z", "sessionId": "s5",
                                            "message": {"content": "[Request interrupted by user]"}})])
        deve(lavori(qi, ora=fine) == [], "un lavoro interrotto da l'utente resta escluso")
        deve(lavori(qa, ora=ts("2026-10-01T13:00:00Z")) == [], "il lavoro ancora aperto non conta")

        def scrivi_x(nome, righe):
            q = d2x / "proj" / nome
            q.parent.mkdir(parents=True, exist_ok=True)
            q.write_text("\n".join(righe) + "\n")
            return q
        # --- difetti trovati dai verificatori: un caso per ciascuno ---
        def ev(tipo, t, testo, sid, **k):  # una riga qualunque: utente o assistente, con i campi che servono al caso
            msg = {"role": "user", "content": testo} if tipo == "user" else {"content": [{"type": "text", "text": testo}]}
            return json.dumps({"type": tipo, "timestamp": t, "sessionId": sid, "message": msg, **k}, ensure_ascii=False)

        def vm(ls):  # (stima, vero, attesa) di ogni lavoro
            return [(e["stima_min"], e["vero_min"], e["attesa_min"]) for e in ls]
        # l'utente torna dopo 8 ore (meno delle 12 del silenzio) con una richiesta senza ⏳: il lavoro vecchio è chiuso
        # a 20 min; né quella richiesta né le successive (10 ore fra l'una e l'altra) si sommano a lui
        q1 = scrivi_x("s1.jsonl", [ev("user", "2026-10-01T10:00:00Z", "fai", "s6", turnOrigin="human"),
                                 ev("assistant", "2026-10-01T10:01:00Z", "⏳ A: 30 min", "s6"),
                                 ev("assistant", "2026-10-01T10:21:00Z", "Fatto.", "s6"),
                                 ev("user", "2026-10-01T18:30:00Z", "un'altra cosa", "s6", turnOrigin="human"),
                                 ev("assistant", "2026-10-01T19:30:00Z", "fatto", "s6"),
                                 ev("user", "2026-10-02T05:30:00Z", "e poi", "s6", turnOrigin="human"),
                                 ev("assistant", "2026-10-02T06:30:00Z", "fatto", "s6")])
        deve(vm(lavori(q1, ora=fine)) == [(30, 20, 0)], f"una richiesta senza stima dopo troppa attesa non si somma al lavoro vecchio: {vm(lavori(q1, ora=fine))}")
        # una stima di avanzamento dopo «a che punto sei?» (ancora, o stessa etichetta) non spezza il lavoro
        q2 = scrivi_x("s2.jsonl", [ev("user", "2026-10-01T10:00:00Z", "fai", "s7", turnOrigin="human"),
                                 ev("assistant", "2026-10-01T10:00:00Z", "⏳ Landing: 60 min", "s7"),
                                 ev("assistant", "2026-10-01T10:25:00Z", "lavoro", "s7"),
                                 ev("user", "2026-10-01T10:26:00Z", "a che punto sei?", "s7", turnOrigin="human"),
                                 ev("assistant", "2026-10-01T10:27:00Z", "⏳ Avanzamento: ancora 20 min", "s7"),
                                 ev("assistant", "2026-10-01T10:45:00Z", "lavoro", "s7"),
                                 ev("user", "2026-10-01T10:46:00Z", "e adesso?", "s7", turnOrigin="human"),
                                 ev("assistant", "2026-10-01T10:47:00Z", "⏳ Landing: 10 min", "s7"),
                                 ev("assistant", "2026-10-01T11:00:00Z", "Fatto.", "s7")])
        deve(vm(lavori(q2, ora=fine)) == [(60, 58, 2)], f"un avanzamento (ancora / stessa etichetta) non apre un lavoro: {vm(lavori(q2, ora=fine))}")
        # la stima arriva dopo 20 minuti di tool: quel tempo non va al lavoro vecchio
        q5 = scrivi_x("s5.jsonl", [ev("user", "2026-10-01T10:00:00Z", "fai", "s8", turnOrigin="human"),
                                 ev("assistant", "2026-10-01T10:01:00Z", "⏳ A: 30 min", "s8"),
                                 ev("assistant", "2026-10-01T10:11:00Z", "Fatto A.", "s8"),
                                 ev("user", "2026-10-01T10:30:00Z", "ora B", "s8", turnOrigin="human"),
                                 json.dumps({"type": "assistant", "timestamp": "2026-10-01T10:50:00Z", "sessionId": "s8",
                                             "message": {"content": [{"type": "tool_use", "name": "Bash", "input": {}}]}}),
                                 ev("assistant", "2026-10-01T10:51:00Z", "⏳ B: 20 min", "s8"),
                                 ev("assistant", "2026-10-01T11:11:00Z", "Fatto B.", "s8")])
        deve(vm(lavori(q5, ora=fine)) == [(30, 10, 0), (20, 20, 0)], f"il tempo prima del ⏳ nuovo non va al lavoro vecchio: {vm(lavori(q5, ora=fine))}")
        # il rifiuto di un tool a metà lavoro non scarta il lavoro; un'interruzione in coda sì; un'interruzione seguita da «continua» no
        q3 = scrivi_x("s3.jsonl", [ev("user", "2026-10-01T10:00:00Z", "fai", "s9", turnOrigin="human"),
                                 ev("assistant", "2026-10-01T10:01:00Z", "⏳ A: 30 min", "s9"),
                                 ev("assistant", "2026-10-01T10:30:00Z", "provo", "s9"),
                                 ev("user", "2026-10-01T10:31:00Z", "[Request interrupted by user for tool use]", "s9"),
                                 ev("assistant", "2026-10-01T11:40:00Z", "Fatto.", "s9")])
        deve(vm(lavori(q3, ora=fine)) == [(30, 99, 0)], f"un tool rifiutato a metà non scarta il lavoro: {vm(lavori(q3, ora=fine))}")
        q4 = scrivi_x("s4.jsonl", [ev("user", "2026-10-01T10:00:00Z", "fai", "s10", turnOrigin="human"),
                                 ev("assistant", "2026-10-01T10:01:00Z", "⏳ A: 30 min", "s10"),
                                 ev("assistant", "2026-10-01T10:30:00Z", "provo", "s10"),
                                 ev("user", "2026-10-01T10:31:00Z", "[Request interrupted by user]", "s10")])
        deve(lavori(q4, ora=fine) == [], "un lavoro che finisce su un'interruzione ha il tempo tagliato e resta fuori")
        q6 = scrivi_x("s6b.jsonl", [ev("user", "2026-10-01T10:00:00Z", "fai", "s11", turnOrigin="human"),
                                  ev("assistant", "2026-10-01T10:01:00Z", "⏳ A: 30 min", "s11"),
                                  ev("assistant", "2026-10-01T10:30:00Z", "provo", "s11"),
                                  ev("user", "2026-10-01T10:31:00Z", "[Request interrupted by user]", "s11"),
                                  ev("user", "2026-10-01T10:33:00Z", "continua", "s11", turnOrigin="human"),
                                  ev("assistant", "2026-10-01T10:50:00Z", "Fatto.", "s11")])
        deve(vm(lavori(q6, ora=fine)) == [(30, 46, 3)], f"interruzione e poi «continua»: il lavoro finisce davvero e conta: {vm(lavori(q6, ora=fine))}")
        # compattazione (anche con turnOrigin human) e system-reminder non sono l'utente: non spezzano e non sono attesa
        for origine in ("human", "sdk", None):
            kk = {} if origine is None else {"turnOrigin": origine}
            q7 = scrivi_x(f"s7-{origine}.jsonl", [
                ev("user", "2026-10-01T10:00:00Z", "fai", "s12", turnOrigin="human"),
                ev("assistant", "2026-10-01T10:01:00Z", "⏳ A: 90 min", "s12"),
                ev("assistant", "2026-10-01T10:40:00Z", "lavoro", "s12"),
                ev("user", "2026-10-01T10:41:00Z", "This session is being continued from a previous conversation that ran out of context.", "s12", **kk),
                ev("assistant", "2026-10-01T10:42:00Z", "⏳ Riprendo A: 30 min", "s12"),
                ev("assistant", "2026-10-01T11:31:00Z", "Fatto.", "s12")])
            deve(vm(lavori(q7, ora=fine)) == [(90, 90, 0)], f"compattazione ({origine}) non chiude né apre lavori: {vm(lavori(q7, ora=fine))}")
        q8 = scrivi_x("s8.jsonl", [
            ev("user", "2026-10-01T10:00:00Z", "fai", "s13", turnOrigin="human"),
            ev("assistant", "2026-10-01T10:01:00Z", "⏳ A: 90 min", "s13"),
            ev("assistant", "2026-10-01T10:11:00Z", "lancio la sessione e aspetto", "s13"),
            ev("user", "2026-10-01T11:12:00Z", '<system-reminder>\nThe session "x" you started has finished.\n</system-reminder>', "s13", turnOrigin="human"),
            ev("assistant", "2026-10-01T11:13:00Z", "ok, proseguo", "s13"),
            ev("user", "2026-10-01T11:20:00Z", '<system-reminder>\nLinked sessions now\n</system-reminder>\n\n altro da fare?', "s13", turnOrigin="human"),
            ev("assistant", "2026-10-01T11:21:00Z", "no", "s13")])
        deve(vm(lavori(q8, ora=fine)) == [(90, 73, 7)], f"un reminder senza testo è lavoro, con testo di l'utente è attesa: {vm(lavori(q8, ora=fine))}")
        # sidechain, meta, tool result, notifiche: nessuno di questi è l'utente e nessuno apre o chiude un lavoro
        q9 = scrivi_x("s9.jsonl", [
            ev("user", "2026-10-01T10:00:00Z", "fai", "s14", turnOrigin="human"),
            ev("assistant", "2026-10-01T10:01:00Z", "⏳ A: 60 min", "s14"),
            ev("assistant", "2026-10-01T10:10:00Z", "⏳ Sotto: 5 min", "s14", isSidechain=True),
            ev("user", "2026-10-01T10:15:00Z", "sotto-agente", "s14", turnOrigin="human", isSidechain=True),
            ev("user", "2026-10-01T10:20:00Z", "meta", "s14", turnOrigin="human", isMeta=True),
            ev("user", "2026-10-01T10:25:00Z", "output di un tool", "s14", turnOrigin="human", toolUseResult={"x": 1}),
            ev("user", "2026-10-01T10:30:00Z", "<task-notification>fatto</task-notification>", "s14", turnOrigin="human"),
            ev("user", "2026-10-01T10:35:00Z", "<task-notification>fatto</task-notification>", "s14", turnOrigin="task_notification"),
            ev("user", "2026-10-01T10:38:00Z", "messaggio di un canale", "s14", turnOrigin="sdk"),
            ev("user", "2026-10-01T10:40:00Z", "<command-name>/model</command-name>", "s14"),
            ev("assistant", "2026-10-01T10:50:00Z", "⏳ B: 20 min", "s14"),
            ev("assistant", "2026-10-01T11:00:00Z", "Fatto.", "s14")])
        deve(vm(lavori(q9, ora=fine)) == [(60, 59, 0)], f"sidechain/meta/tool result/notifiche: {vm(lavori(q9, ora=fine))}")
        # la stima si cerca ai primi messaggi di testo del turno; più tardi conta solo la riga ⏳ (una frase con «stima» no)
        q10 = scrivi_x("s10.jsonl", [ev("user", "2026-10-01T10:00:00Z", "fai", "s15", turnOrigin="human"),
                                     ev("assistant", "2026-10-01T10:01:00Z", "⏳ A: 60 min", "s15"),
                                     ev("user", "2026-10-01T10:10:00Z", "continua", "s15", turnOrigin="human"),
                                     ev("assistant", "2026-10-01T10:11:00Z", "uno", "s15"),
                                     ev("assistant", "2026-10-01T10:12:00Z", "due", "s15"),
                                     ev("assistant", "2026-10-01T10:30:00Z", "la stima di prima era 30 min", "s15"),
                                     ev("assistant", "2026-10-01T10:40:00Z", "⏳ B: 15 min", "s15"),
                                     ev("assistant", "2026-10-01T10:55:00Z", "Fatto.", "s15")])
        deve(vm(lavori(q10, ora=fine)) == [(60, 20, 9), (15, 15, 0)], f"lontano dalla partenza conta solo la riga ⏳: {vm(lavori(q10, ora=fine))}")
        # l'agente tace più di 12 ore (nessun messaggio umano) e poi riparla: il lavoro è chiuso a prima del silenzio
        q11 = scrivi_x("s11b.jsonl", [ev("user", "2026-10-01T10:00:00Z", "fai", "s16", turnOrigin="human"),
                                      ev("assistant", "2026-10-01T10:01:00Z", "⏳ A: 30 min", "s16"),
                                      ev("assistant", "2026-10-01T10:21:00Z", "aspetto", "s16"),
                                      ev("assistant", "2026-10-02T00:00:00Z", "ancora io", "s16"),
                                      ev("assistant", "2026-10-02T00:30:00Z", "e finisco", "s16")])
        deve(vm(lavori(q11, ora=fine)) == [(30, 20, 0)] and lavori(q11, ora=fine)[0]["fermo_min"] == 0,
             f"oltre 12 ore di silenzio senza l'utente chiude il lavoro, quello che segue non è suo: {vm(lavori(q11, ora=fine))}")
        # --- secondo giro dei verificatori ---
        def tu(t, nome, idd, sid):  # l'agente chiama un tool
            return json.dumps({"type": "assistant", "timestamp": t, "sessionId": sid, "message": {"content": [
                {"type": "tool_use", "id": idd, "name": nome, "input": {}}]}})

        def tr(t, idd, sid):  # il tool risponde (o l'utente, se è una domanda o un permesso): arriva come tool_result
            return json.dumps({"type": "user", "timestamp": t, "sessionId": sid, "toolUseResult": {"x": 1},
                               "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": idd, "content": "ok"}]}})
        def iso(m):  # minuti dalla mezzanotte del 1/10 -> timestamp
            return f"2026-10-{1 + m // 1440:02d}T{m % 1440 // 60:02d}:{m % 60:02d}:00Z"
        # una risposta a AskUserQuestion dopo 4 ore è attesa di l'utente, non lavoro
        t1 = scrivi_x("t1.jsonl", [ev("user", "2026-10-01T10:00:00Z", "fai", "u1", turnOrigin="human"),
                                   ev("assistant", "2026-10-01T10:01:00Z", "⏳ A: 30 min", "u1"),
                                   tu("2026-10-01T10:10:00Z", "AskUserQuestion", "q1", "u1"), tr("2026-10-01T14:10:00Z", "q1", "u1"),
                                   ev("assistant", "2026-10-01T14:20:00Z", "Fatto.", "u1")])
        deve(vm(lavori(t1, ora=fine)) == [(30, 19, 240)], f"AskUserQuestion: le 4 ore di attesa non sono lavoro: {vm(lavori(t1, ora=fine))}")
        # anche una risposta rapida a AskUserQuestion (5 minuti, sotto la soglia dei permessi) è attesa di l'utente
        t8 = scrivi_x("t8.jsonl", [ev("user", "2026-10-01T10:00:00Z", "fai", "u8", turnOrigin="human"),
                                   ev("assistant", "2026-10-01T10:01:00Z", "⏳ A: 30 min", "u8"),
                                   tu("2026-10-01T10:10:00Z", "AskUserQuestion", "q8", "u8"), tr("2026-10-01T10:15:00Z", "q8", "u8"),
                                   ev("assistant", "2026-10-01T10:25:00Z", "Fatto.", "u8")])
        deve(vm(lavori(t8, ora=fine)) == [(30, 19, 5)], f"AskUserQuestion risposta in 5 minuti: attesa 5, lavoro 19: {vm(lavori(t8, ora=fine))}")
        # un permesso (Bash fermo 4 ore in attesa del sì) è attesa; un Bash di 5 minuti e un Agent di 3 ore sono lavoro
        t2 = scrivi_x("t2.jsonl", [ev("user", "2026-10-01T10:00:00Z", "fai", "u2", turnOrigin="human"),
                                   ev("assistant", "2026-10-01T10:01:00Z", "⏳ A: 30 min", "u2"),
                                   tu("2026-10-01T10:10:00Z", "Bash", "b1", "u2"), tr("2026-10-01T14:10:00Z", "b1", "u2"),
                                   tu("2026-10-01T14:11:00Z", "Bash", "b2", "u2"), tr("2026-10-01T14:16:00Z", "b2", "u2"),
                                   tu("2026-10-01T14:17:00Z", "Agent", "g1", "u2"), tr("2026-10-01T17:17:00Z", "g1", "u2"),
                                   ev("assistant", "2026-10-01T17:20:00Z", "Fatto.", "u2")])
        deve(vm(lavori(t2, ora=fine)) == [(30, 9 + 3 * 60 + 10, 240)], f"permesso = attesa, Bash breve e Agent lungo = lavoro: {vm(lavori(t2, ora=fine))}")
        # catena di richieste senza ⏳, ognuna a 5 h 30 dalla precedente: il lavoro vecchio resta quello di 20 min
        ch = [ev("user", "2026-10-01T10:00:00Z", "fai", "u3", turnOrigin="human"), ev("assistant", "2026-10-01T10:01:00Z", "⏳ A: 30 min", "u3"),
              ev("assistant", "2026-10-01T10:21:00Z", "Fatto.", "u3")]
        for k in range(4):
            m0 = 15 * 60 + 330 * k  # ogni richiesta 5 h 30 dopo la precedente, 40 minuti di lavoro
            ch += [ev("user", iso(m0), f"altra cosa {k}", "u3", turnOrigin="human"), ev("assistant", iso(m0 + 40), f"fatto {k}", "u3")]
        t3 = scrivi_x("t3.jsonl", ch)
        deve(vm(lavori(t3, ora=fine)) == [(30, 20, 0)], f"cinque richieste scollegate senza ⏳ non sono un lavoro solo: {vm(lavori(t3, ora=fine))}")
        # anche con pause brevi (1 h 30 l'una) la catena ha un tetto: attesa totale sotto ATTESA_MAX_ORE + una pausa
        ch2 = [ev("user", "2026-10-01T10:00:00Z", "fai", "u4", turnOrigin="human"), ev("assistant", "2026-10-01T10:01:00Z", "⏳ A: 30 min", "u4"),
               ev("assistant", "2026-10-01T10:21:00Z", "Fatto.", "u4")]
        for k in range(4):
            m0 = 10 * 60 + 21 + 90 * (k + 1) + 20 * k  # 1 h 30 dopo l'ultimo messaggio dell'agente
            ch2 += [ev("user", iso(m0), f"altra cosa {k}", "u4", turnOrigin="human"), ev("assistant", iso(m0 + 20), f"fatto {k}", "u4")]
        l4 = lavori(scrivi_x("t4.jsonl", ch2), ora=fine)
        deve(len(l4) == 1 and l4[0]["attesa_min"] <= ATTESA_MAX_ORE * 60 and l4[0]["turni"] == 2, f"la catena di pause brevi ha un tetto: {vm(l4)}")
        # la stessa etichetta riusata per una richiesta nuova (più lunga) apre un lavoro; il residuo (più corto) no
        t5 = scrivi_x("t5.jsonl", [ev("user", "2026-10-01T10:00:00Z", "fai", "u5", turnOrigin="human"),
                                   ev("assistant", "2026-10-01T10:01:00Z", "⏳ Verifica: 20 min", "u5"),
                                   ev("assistant", "2026-10-01T10:21:00Z", "Fatto.", "u5"),
                                   ev("user", "2026-10-01T10:30:00Z", "ora Y, tutt'altro", "u5", turnOrigin="human"),
                                   ev("assistant", "2026-10-01T10:31:00Z", "⏳ Verifica: 90 min", "u5"),
                                   ev("assistant", "2026-10-01T12:01:00Z", "Fatto Y.", "u5")])
        deve(vm(lavori(t5, ora=fine)) == [(20, 20, 0), (90, 90, 0)], f"stessa etichetta, richiesta nuova: apre un lavoro: {vm(lavori(t5, ora=fine))}")
        # frequenze e citazioni non sono stime
        deve(minuti("⏳ Controllo il merge ogni 2 minuti, per al massimo 90 minuti") == 90, "una frequenza non è una durata")
        deve(minuti("ogni 2 minuti") is None and minuti("ogni mezz'ora") is None and minuti("ogni 2-3 ore") is None, "ogni X = ritmo")
        deve(stima_in("stima.** Codex ci lavora da 2 ore e non ha ancora finito") is None, "una citazione di stima oltre la frase non conta")
        deve((stima_in("Parto: render e giuria sul PC. Stima 30 min. Prima guardo.") or (None,))[0] == 30
             and (stima_in("Parto: card sovrapposte… Stima circa 1 ora, poi la giuria.") or (None,))[0] == 60
             and (stima_in("Parto. Stima 2 ore.") or (None,))[0] == 120 and "render" in stima_in("Parto: render sul PC. Stima 30 min.")[1],
             "«Parto: cosa. Stima N min.» è una stima detta")
        deve(stima_in("Stima: 2 ore.")[0] == 120 and stima_in("la stima è 1.5 ore")[0] == 90, "la stima nella sua frase (anche con un punto decimale)")
        deve(minuti("30 ore") is None and minuti("24 ore") == 1440 and minuti("25 ore") is None, "oltre le 24 ore non è una stima")
        # i rapporti fuori soglia non giudicano nessun metodo
        base = [{"t0": f"2026-10-{1 + i // 20:02d}T{i % 20:02d}:00", "stima_min": 10, "vero_min": 20, "tipo": "cura"} for i in range(15)]
        sporco = base + [{"t0": "2026-10-03T00:00", "stima_min": 2, "vero_min": 873, "tipo": "cura"}]
        deve(walk_forward(sporco) == walk_forward(base) and "1 con rapporto fuori" in tabella_misura(sporco),
             "un rapporto da 436 resta fuori dal walk-forward e la tabella lo dice")
        # hook automatici dopo molte ore: non chiudono il lavoro, non sono l'utente; il buco fermo non è lavoro né attesa
        t6 = scrivi_x("t6.jsonl", [ev("user", "2026-10-01T10:00:00Z", "fai", "u6", turnOrigin="human"),
                                   ev("assistant", "2026-10-01T10:01:00Z", "⏳ A: 30 min", "u6"),
                                   ev("assistant", "2026-10-01T10:21:00Z", "aspetto il giro", "u6"),
                                   ev("user", "2026-10-01T18:00:00Z", "Stop hook feedback:\n[x]: continua", "u6"),
                                   ev("assistant", "2026-10-01T18:05:00Z", "riprendo", "u6"),
                                   ev("assistant", "2026-10-01T18:40:00Z", "finito", "u6")])
        l6 = lavori(t6, ora=fine)
        deve(vm(l6) == [(30, 55, 0)] and l6[0]["fermo_min"] == 464, f"hook dopo 7 ore: il lavoro dopo conta, il buco è fermo e non attesa: {l6}")
        t7 = scrivi_x("t7.jsonl", [ev("user", "2026-10-01T10:00:00Z", "fai", "u7", turnOrigin="human"),
                                   ev("assistant", "2026-10-01T10:01:00Z", "⏳ A: 30 min", "u7"),
                                   ev("assistant", "2026-10-01T10:21:00Z", "aspetto il giro", "u7"),
                                   ev("user", "2026-10-01T12:00:00Z", "Goal check-in: «x» is still active", "u7", turnOrigin="human"),
                                   ev("assistant", "2026-10-01T12:05:00Z", "riprendo", "u7"),
                                   ev("assistant", "2026-10-01T12:40:00Z", "finito", "u7")])
        deve(vm(lavori(t7, ora=fine)) == [(30, 159, 0)], f"un hook dopo 2 ore non è attesa di l'utente: {vm(lavori(t7, ora=fine))}")
        # terzo giro: l'agente riprende dopo l'utente con un silenzio di ore (qui un permesso/domanda risposto in 5 minuti, poi
        # nessuna riga fino alle 18:00): il buco fra la risposta e la ripresa è fermo, non lavoro
        t9 = scrivi_x("t9.jsonl", [ev("user", "2026-10-01T10:00:00Z", "fai", "u9", turnOrigin="human"),
                                   ev("assistant", "2026-10-01T10:01:00Z", "⏳ A: 30 min", "u9"),
                                   tu("2026-10-01T10:10:00Z", "AskUserQuestion", "q9", "u9"), tr("2026-10-01T10:15:00Z", "q9", "u9"),
                                   ev("assistant", "2026-10-01T18:00:00Z", "riprendo", "u9"),
                                   ev("assistant", "2026-10-01T18:20:00Z", "Fatto.", "u9")])
        l9 = lavori(t9, ora=fine)
        deve(vm(l9) == [(30, 29, 5)] and l9[0]["fermo_min"] == 465, f"silenzio oltre SILENZIO_ORE dopo la pausa di l'utente: va in fermo: {l9}")
        # la risposta a una domanda scritta in chiaro, anche dopo 3 ore, è attesa dello stesso lavoro e non una richiesta nuova
        t10 = scrivi_x("t10.jsonl", [ev("user", "2026-10-01T10:00:00Z", "fai", "u10", turnOrigin="human"),
                                     ev("assistant", "2026-10-01T10:01:00Z", "⏳ Landing: 120 min", "u10"),
                                     ev("assistant", "2026-10-01T10:21:00Z", "Quale versione preferisci, A o B?", "u10"),
                                     ev("user", "2026-10-01T13:30:00Z", "la B", "u10", turnOrigin="human"),
                                     ev("assistant", "2026-10-01T13:31:00Z", "ok, procedo", "u10"),
                                     ev("assistant", "2026-10-01T15:00:00Z", "Fatto.", "u10"),
                                     ev("user", "2026-10-01T15:10:00Z", "grazie, e il resto?", "u10", turnOrigin="human"),
                                     ev("assistant", "2026-10-01T15:20:00Z", "ecco", "u10")])
        deve(vm(lavori(t10, ora=fine)) == [(120, 120, 199)],
             f"risposta a una domanda dopo 3 ore: stesso lavoro, e la sua attesa non entra nel tetto delle richieste: {vm(lavori(t10, ora=fine))}")
        t11 = scrivi_x("t11.jsonl", [ev("user", "2026-10-01T10:00:00Z", "fai", "u11", turnOrigin="human"),
                                     ev("assistant", "2026-10-01T10:01:00Z", "⏳ Landing: 120 min", "u11"),
                                     ev("assistant", "2026-10-01T10:21:00Z", "Fatto, tutto in produzione.", "u11"),
                                     ev("user", "2026-10-01T13:30:00Z", "ora un'altra cosa", "u11", turnOrigin="human"),
                                     ev("assistant", "2026-10-01T13:31:00Z", "ok, procedo", "u11"),
                                     ev("assistant", "2026-10-01T15:00:00Z", "Fatto.", "u11")])
        deve(vm(lavori(t11, ora=fine)) == [(120, 20, 0)], f"senza domanda, dopo 3 ore è una richiesta nuova: {vm(lavori(t11, ora=fine))}")
        # il walk-forward conta le attese e i buchi fermi nella fine di un lavoro: non erano ancora finiti alla partenza del successivo
        lenti = [{"t0": f"2026-10-01T{i:02d}:00", "stima_min": 10, "vero_min": 20, "attesa_min": 600, "tipo": "x"} for i in range(14)]
        deve(abs(errore_mediano(walk_forward(lenti)["fattore unico"]) - 2) < 1e-9, "lavori con attesa lunga non sono finiti alla partenza del successivo")
        fermi = [dict(e, attesa_min=0, fermo_min=600) for e in lenti]
        deve(abs(errore_mediano(walk_forward(fermi)["fattore unico"]) - 2) < 1e-9, "anche il fermo conta nella fine di un lavoro")
        # un transcript sparito mentre si legge non fa cadere la raccolta
        deve(lavori(d2x / "proj" / "non-esiste.jsonl", ora=fine) == [], "un transcript sparito dà nessun lavoro")
        # --- fine difetti dei verificatori (le parti sul registro sono più sotto) ---
        def due_tipi():
            return [{"t0": f"2026-10-{1 + i // 20:02d}T{i % 20:02d}:00", "stima_min": 10, "vero_min": 40 if i % 2 == 0 else 5,
                     "tipo": "a" if i % 2 == 0 else "b"} for i in range(40)]
        # (c) misura su un registro sintetico con errori noti: ogni lavoro dura il doppio della stima
        def sint(rs, tipo="cura"):
            return [{"t0": f"2026-10-{1 + i // 20:02d}T{i % 20:02d}:00", "stima_min": 10, "vero_min": 10 * r, "tipo": tipo}
                    for i, r in enumerate(rs)]
        err = walk_forward(sint([2.0] * 15))
        deve(len(err["a occhio"]) == 6 and abs(errore_mediano(err["a occhio"]) - 2) < 1e-9
             and abs(errore_mediano(err["fattore unico"]) - 1) < 1e-9 and quota(err["a occhio"], 1.5) == 0
             and quota(err["a occhio"], 2) == 1 and quota(err["fattore unico"], 1.5) == 1,
             f"misura: a occhio ×2 (0% entro ×1,5, 100% entro ×2), fattore unico ×1: {err}")
        deve(walk_forward(sint([2.0] * 9))["a occhio"] == [], "il walk-forward parte dal decimo lavoro")
        deve(copertura(sint([2.0] * 15), "fattore unico") == (1.0, 1.0), "copertura: rapporto sempre uguale, tutti dentro")
        deve(copertura(sint([1 + 0.5 * i for i in range(15)]), "fattore unico") == (0.0, 0.0),
             "copertura: ogni lavoro sfora più dei precedenti, nessuno dentro")
        deve("2,00×" in tabella_misura(sint([2.0] * 15)) and "100%" in tabella_misura(sint([2.0] * 15)), "tabella misura")
        # (e) niente batte a occhio: ratio centrati su 1 con rumore, la correzione aggiunge solo rumore
        rumore = [1.04, 1.65, 0.69, 1.49, 0.9, 0.9, 2.14, 1.07, 0.98, 1.34, 1.57, 0.99, 1.27, 0.68, 0.86, 0.84, 0.59, 0.55, 0.52, 0.91,
                  0.93, 0.88, 1.03, 0.59, 0.97, 1.1, 1.35, 0.71, 0.85, 0.45, 0.82, 0.42, 0.57, 1.55, 0.41, 1.38, 1.14, 0.88, 1.2, 1.23]
        ew = walk_forward(sint(rumore))
        deve(all(errore_mediano(ew[m]) > errore_mediano(ew["a occhio"]) for m in METODI[1:]), "rumore: nessun metodo batte a occhio")
        v, msg = correggi("30 min", reg=sint(rumore))
        deve(v == 30 and "a occhio: qui la correzione non aiuta, errore ×1,27 a occhio contro ×1,33 con" in msg, f"correggi dice che non aiuta: {msg}")
        v, msg = correggi("30 min", reg=sint([2.0] * 45))
        deve(round(v) == 60 and "non aiuta" not in msg and "errore ×1,0 contro ×2,0 a occhio" in msg, f"correggi usa il metodo che batte: {msg}")
        # il vantaggio c'è ma è dentro il rumore (5% di errore in meno): non si applica; con meno di 30 lavori valutati nemmeno
        bordo = [0.67, 3.66, 0.9, 0.87, 1.62, 1.33, 0.94, 2.69, 3.84, 1.23, 1.41, 1.05, 1.07, 1.54, 0.49, 1.21, 0.75, 0.87, 1.49, 0.69,
                 0.95, 0.85, 2.43, 1.48, 0.73, 0.88, 1.77, 0.67, 1.52, 0.82, 1.06, 0.52, 0.84, 1.43, 0.63, 1.11, 0.81, 0.78, 0.65, 0.64, 0.68, 1.16]
        # sempre ottimista ma molto disperso: l'errore mediano cala solo del 3%, la stima a occhio sta dentro 13 volte su 51
        ottimista = ([1.2, 0.8, 1.5, 2.0] * 15)[:60]
        ok_o, _, _, _, tolta_o = giudizio(sint(ottimista), tutti=True)
        deve(ok_o and 0 < tolta_o < MARGINE_MIN and distorsione(sint(ottimista))[2] < SOGLIA_P,
             f"una stima a occhio sempre ottimista si corregge anche con poco vantaggio: {tolta_o:.3f}")
        deve(distorsione(sint(bordo))[2] > SOGLIA_P, "il rumore che sbaglia da tutte e due le parti non è una distorsione")
        ok_, _, _, _, tolta_ = giudizio(sint(bordo))
        v, msg = correggi("30 min", reg=sint(bordo))
        deve(not ok_ and 0 < tolta_ < MARGINE_MIN and v == 30 and "non aiuta" in msg, f"un vantaggio sotto il margine non si applica: {tolta_:.3f} {msg}")
        v, msg = correggi("30 min", reg=sint([2.0] * 30))
        deve(v == 30 and "non aiuta" in msg and "21 lavori valutati su 30" in msg, f"con meno di 30 lavori valutati non si corregge: {msg}")
        # misura e correggi dicono la stessa cosa sullo stesso registro (con il tipo, quando serve)
        for nome_r, rr, tp in (("rumore", sint(rumore), None), ("bordo", sint(bordo), None), ("costante", sint([2.0] * 45), None),
                               ("pochi", sint([2.0] * 30), None), ("due tipi", due_tipi(), "a")):
            _, m_c = correggi("30 min", tp, reg=rr)
            ultima = tabella_misura(rr).splitlines()[-1]
            deve(("non aiuta" in m_c) == ("non aiuta" in ultima), f"misura e correggi discordano su {nome_r}: «{ultima}» / «{m_c}»")
        # registro con due tipi: «a» dura 4 volte la stima, «b» mezza (40 lavori alternati, un'ora l'uno dall'altro)
        due = due_tipi()
        eu = walk_forward(due)
        deve(errore_mediano(eu["per tipo"]) < 1.01 and errore_mediano(eu["fattore unico"]) > 5
             and abs(errore_mediano(eu["a occhio"]) - 2) < 0.01, f"per tipo e fattore unico sono metodi diversi: {[(m, errore_mediano(eu[m])) for m in METODI]}")
        v, msg = correggi("30 min", "a", reg=due)
        deve(round(v) == 120 and "per tipo" in msg and "di a" in msg, f"correggi col tipo noto usa il fattore del tipo: {msg}")
        for senza in (None, "zzz"):  # senza tipo, o con un tipo che non c'è, «per tipo» non è applicabile: non lo si dichiara
            v, msg = correggi("30 min", senza, reg=due)
            deve("per tipo" not in msg and ("non aiuta" in msg or "fattore unico" in msg or "ultimi 30" in msg),
                 f"correggi senza tipo ({senza}) non dichiara «per tipo»: {msg}")
            deve("non aiuta" in msg and round(v) == 30, f"correggi senza tipo: i metodi applicabili peggiorano, a occhio: {msg}")
        # ultimi 30: solo gli ultimi 30 lavori (30 da ×1, poi 30 da ×3: il fattore degli ultimi 30 è 3, quello di tutti 2)
        cambio = [{"t0": f"2026-10-{1 + i // 20:02d}T{i % 20:02d}:00", "stima_min": 10, "vero_min": 10 if i < 30 else 30, "tipo": "x"}
                  for i in range(60)]
        deve(fattore_di("ultimi 30", cambio)[0] == 3 and fattore_di("fattore unico", cambio)[0] == 2, "ultimi 30 usa solo gli ultimi 30")
        # il walk-forward ordina per t0: lo stesso registro in disordine dà gli stessi errori
        disordine = list(reversed(cambio))
        deve(walk_forward(disordine) == walk_forward(cambio), "il walk-forward ordina per partenza")
        # nessun look-ahead: lavori lunghi e sovrapposti (10 ore l'uno, uno all'ora) non sono finiti quando parte il successivo
        lunghi = [{"t0": f"2026-10-01T{i:02d}:00", "stima_min": 10, "vero_min": 300, "tipo": "x"} for i in range(14)]
        el = walk_forward(lunghi)
        deve(abs(errore_mediano(el["fattore unico"]) - 30) < 1e-6, f"il walk-forward non usa lavori non ancora finiti: {errore_mediano(el['fattore unico'])}")
        # (d) ricostruzione al cambio di versione: righe a turni e righe a lavori non si mescolano
        global PROJ, REG, VISTO, TOPICS_DB
        salvati = (PROJ, REG, VISTO, TOPICS_DB)
        TOPICS_DB = d2 / "non-c-e.db"  # le raccolte qui sotto non devono leggere il DB vero di Topics
        try:
            PROJ, REG = d2, d2 / "stato" / "registro.jsonl"
            VISTO = REG.with_name("ultimo-giro.json")
            REG.parent.mkdir()
            REG.write_text(json.dumps({"sid": "vecchio", "t0": "2026-09-01T10:00", "stima_min": 5, "vero_min": 9, "tipo": "altro",
                                       "riga": "turno"}) + "\n")
            VISTO.write_text(json.dumps({"ora": ts("2026-10-02T00:00:00Z")}))
            deve(da_ricostruire() and leggi_registro() == [], "un registro a turni va ricostruito e non si legge")
            VISTO.write_text(json.dumps({"ora": time.time(), "v": VERSIONE}))  # giro recente e alla versione giusta, ma le righe sono a turni
            deve(stantio(), "un registro a turni è stantio anche se l'ultimo giro è recente: la raccolta deve ripartire")
            VISTO.write_text(json.dumps({"ora": ts("2026-10-02T00:00:00Z")}))
            raccogli(giorni=3650, ora=fine)
            righe = leggi_righe()
            deve(versione_ok(righe) and "vecchio" not in {r["sid"] for r in righe} and len(righe) == 4,
                 f"dopo la ricostruzione solo lavori: {[(r['sid'], r.get('v')) for r in righe]}")
            REG.write_text(REG.read_text() + json.dumps({"v": VERSIONE, "sid": "tenuto", "t0": "2026-09-02T10:00", "stima_min": 5,
                                                         "vero_min": 9, "tipo": "altro", "riga": "x"}) + "\n")
            raccogli(giorni=3650, ora=fine + 60)
            deve(not da_ricostruire() and "tenuto" in {r["sid"] for r in leggi_righe()}, "a versione uguale la raccolta aggiunge e non azzera")
            # il formato del giro: righe giuste ma ultimo-giro senza versione (o con una vecchia) = si ricostruisce
            VISTO.write_text(json.dumps({"ora": fine}))
            deve(da_ricostruire(), "un ultimo-giro senza versione fa ricostruire")
            VISTO.write_text(json.dumps({"ora": fine, "v": VERSIONE - 1}))
            deve(da_ricostruire(), "un ultimo-giro di una versione vecchia fa ricostruire")
            VISTO.write_text(json.dumps({"ora": fine, "v": VERSIONE}))
            deve(not da_ricostruire(), "righe e giro alla versione corrente: niente da ricostruire")
            salvo = REG.read_text()
            REG.write_text(salvo + json.dumps({"sid": "turno", "t0": "2026-09-03T10:00", "stima_min": 5, "vero_min": 9, "tipo": "x"}) + "\n")
            deve(da_ricostruire(), "una riga a turni nel registro fa ricostruire anche se il giro è alla versione corrente")
            REG.write_text(salvo + json.dumps({"v": VERSIONE - 1, "sid": "lavori-vecchi", "t0": "2026-09-04T10:00", "stima_min": 5,
                                                "vero_min": 9, "tipo": "x", "riga": "y"}) + "\n")
            deve(da_ricostruire(), "righe di una versione vecchia dei lavori fanno ricostruire")
            REG.write_text(salvo)
            # un fork riporta la stessa cronologia sotto un altro sessionId: nel registro resta una riga sola (la più lunga)
            d3 = Path(tempfile.mkdtemp(prefix="stime-test-"))
            try:
                storia = [ev("user", "2026-10-01T10:00:00Z", "fai", "orig", turnOrigin="human"),
                          ev("assistant", "2026-10-01T10:01:00Z", "⏳ Fork: 30 min", "orig"),
                          ev("assistant", "2026-10-01T10:21:00Z", "lavoro", "orig")]
                for nome, sid_, resto in (("orig", "orig", []), ("fork", "fork", [ev("assistant", "2026-10-01T10:40:00Z", "ancora", "fork")])):
                    (d3 / "proj").mkdir(exist_ok=True)
                    (d3 / "proj" / f"{nome}.jsonl").write_text("\n".join([r.replace('"orig"', f'"{sid_}"') for r in storia] + resto) + "\n")
                PROJ, REG = d3, d3 / "stato" / "registro.jsonl"
                VISTO = REG.with_name("ultimo-giro.json")
                raccogli(giorni=3650, ora=fine)
                righe3 = leggi_righe()
                deve(len(righe3) == 1 and righe3[0]["sid"] == "fork" and righe3[0]["vero_min"] == 39,
                     f"una sessione derivata non conta due volte lo stesso lavoro: {[(r['sid'], r['vero_min']) for r in righe3]}")
            finally:
                import shutil
                shutil.rmtree(d3, ignore_errors=True)
                PROJ, REG = d2, d2 / "stato" / "registro.jsonl"
                VISTO = REG.with_name("ultimo-giro.json")
            # raccolta: un'altra in corso = salta; un link rotto (transcript sparito) non la fa cadere; lo scambio che
            # fallisce una volta si riprova; il temporaneo è di un solo processo
            lock = open(REG.with_name("raccogli.lock"), "w")
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            deve(raccogli(giorni=3650, ora=fine + 120) is None, "con un'altra raccolta in corso questa salta")
            lock.close()
            (d2 / "proj" / "sparito.jsonl").symlink_to(d2 / "proj" / "non-esiste-piu.jsonl")
            vero_replace, chiamate = os.replace, []

            def replace_instabile(a_, b_):
                chiamate.append(a_)
                if len(chiamate) == 1:
                    raise FileNotFoundError(a_)
                return vero_replace(a_, b_)
            os.replace = replace_instabile
            try:
                r_ = raccogli(giorni=3650, ora=fine + 180)
            finally:
                os.replace = vero_replace
            deve(r_ is not None and len(chiamate) == 2 and str(os.getpid()) in str(chiamate[0]) and not list(REG.parent.glob("*.tmp")),
                 f"raccolta con transcript sparito e scambio instabile: {r_} {chiamate}")
            # (f) i turni del motore nativo di Topics, da un DB sintetico: il tempo di lavoro attraverso i turni, le attese di
            # l'utente fuori, i messaggi del server che non aprono lavori, un turno fermato che non conta, la lettura
            # incrementale e un lavoro tenuto una volta sola
            d4 = Path(tempfile.mkdtemp(prefix="stime-topics-"))
            try:
                PROJ, REG = d4 / "proj", d4 / "stato" / "registro.jsonl"
                VISTO = REG.with_name("ultimo-giro.json")
                TOPICS_DB = d4 / "topics.db"
                PROJ.mkdir()
                con = sqlite3.connect(TOPICS_DB)
                con.executescript("CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT NOT NULL UNIQUE);"
                                  "CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT NOT NULL, role TEXT NOT NULL,"
                                  " content TEXT NOT NULL DEFAULT '', timestamp TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0,"
                                  " branch_index INTEGER NOT NULL DEFAULT 0, end_reason TEXT, latency_ms INTEGER, blocks TEXT);"
                                  "CREATE INDEX idx_messages_timestamp ON messages(timestamp);")
                n_msg = [0]

                def riga(topic, quando, role, testo, latenza=None, fine="done"):
                    n_msg[0] += 1
                    con.execute("INSERT INTO messages VALUES (?,?,?,?,?,?,0,?,?,NULL)", (f"m{n_msg[0]}", f"topic:{topic}", role, testo,
                                f"2026-10-{quando}Z", n_msg[0], fine if role == "assistant" else None, latenza))
                for tid in ("uno", "due", "tre", "quattro"):
                    con.execute("INSERT INTO topics VALUES (?,?)", (f"id-{tid}", f"topic:{tid}"))
                # uno: stima a 30 min, 10 min di turno, un comando in fondo che finisce 30 min dopo (lavoro del lavoro), un turno da
                # 5 min; l'utente risponde dopo 75 min (attesa, non lavoro), un turno da 2 min: 10 + 30 + 5 + 2 = 47 min veri
                riga("uno", "01T10:00:00.000", "user", "Rifai la landing")
                riga("uno", "01T10:00:01.000", "assistant", "⏳ Landing: 30 min\nParto.", 600000)
                riga("uno", "01T10:10:02.000", "user", "Command `build` finished: exit 0 after 9m")
                riga("uno", "01T10:40:00.000", "assistant", "Fatto.", 300000)
                riga("uno", "01T12:00:00.000", "user", "ok, vai avanti")
                riga("uno", "01T12:00:01.000", "assistant", "Ancora un ritocco.", 120000)
                # due: il server riapre un obiettivo e l'agente scrive un ⏳: nessuno l'ha chiesto, non è un lavoro
                riga("due", "01T10:00:00.000", "user", "Objective still open: finire la cura")
                riga("due", "01T10:00:01.000", "assistant", "⏳ Cura: 10 min", 900000)
                # quattro: turno fermato da l'utente, tempo tagliato
                riga("quattro", "01T10:00:00.000", "user", "Prova a fare X")
                riga("quattro", "01T10:00:01.000", "assistant", "⏳ Prova: 20 min", 300000, "stopped")
                con.commit()
                con.close()
                prima_db = (TOPICS_DB.read_bytes(), sorted(f for f in os.listdir(d4) if f.startswith("topics.db")))
                ora_t = ts("2026-10-05T00:00:00Z")
                r1 = raccogli(giorni=3650, ora=ora_t)
                righe_t = leggi_righe()
                deve(r1 is not None and r1[1] == 1 and len(righe_t) == 1 and righe_t[0]["sid"] == "id-uno"
                     and abs(righe_t[0]["vero_min"] - 47.0) < 0.2 and righe_t[0]["stima_min"] == 30 and abs(righe_t[0]["attesa_min"] - 75.0) < 0.2,
                     f"Topics: un solo lavoro, 47 min veri e 75 di attesa, sid = id del topic: {r1} {righe_t}")
                deve((TOPICS_DB.read_bytes(), sorted(f for f in os.listdir(d4) if f.startswith("topics.db"))) == prima_db, "il DB di Topics è aperto solo in lettura: niente scritture, niente file nuovi")
                # incrementale: il topic «tre» arriva dopo; il giro dopo rilegge solo i topic con messaggi nuovi (uno è fuori dalla finestra)
                con = sqlite3.connect(TOPICS_DB)
                riga("tre", "05T12:00:00.000", "user", "Controlla il deploy")
                riga("tre", "05T12:00:01.000", "assistant", "stima 20 min", 600000)
                con.commit()
                con.close()
                r2 = raccogli(giorni=3650, ora=ts("2026-10-06T00:00:00Z"))
                deve(r2 is not None and r2[0] == 1 and r2[1] == 2 and r2[4] == 1, f"Topics: lettura incrementale, solo il topic nuovo: {r2}")
                r3 = raccogli(giorni=3650, ora=ts("2026-10-06T00:01:00Z"))
                deve(r3 is not None and r3[0] == 0 and r3[1] == 2 and len(leggi_righe()) == 2, f"Topics: un lavoro si tiene una volta sola: {r3}")
                TOPICS_DB = d4 / "manca.db"
                r4 = raccogli(giorni=3650, ora=ts("2026-10-07T00:00:00Z"))
                deve(r4 is not None and r4[1] == 2 and r4[4] == 0, f"Topics: senza DB la raccolta va avanti con quello che ha: {r4}")
            finally:
                import shutil
                shutil.rmtree(d4, ignore_errors=True)
        finally:
            PROJ, REG, VISTO, TOPICS_DB = salvati
    finally:
        import shutil
        shutil.rmtree(d2, ignore_errors=True)
        shutil.rmtree(d2x, ignore_errors=True)
    adesso = datetime.now().astimezone().replace(hour=10, minute=0)
    for t, att in (("⏳ Landing: 80 min", False), ("⏳ Landing: 80 min, a pezzi: primo pezzo in 30 min", True),
                   ("⏳ Fix: 30 min", True), ("⏳ Fix: 30 min, consegno stasera", False), ("parto, nessuna stima", True)):
        deve(cancello(t, adesso)[0] == att, f"cancello({t!r}) = {cancello(t, adesso)}, atteso {att}")
    deve(not cancello("⏳ Fix: 50 min", adesso.replace(hour=18, minute=30))[0], "fine dopo le 19 bloccata")
    print("VERDE" if not male else "ROSSO: " + " · ".join(male))
    return 0 if not male else 1


PARZIALE = re.compile(r"a pezzi|consegna parziale|primo pezzo|primo blocco|consegno (?:un )?(?:primo|parziale)|poi anteprima|intanto", re.I)
SERALE = re.compile(r"stasera|in serata|\bdopo le 19\b|\balle (?:19|2[0-3])(?:[:.]\d\d)?\b", re.I)
LIMITE_MIN, FINE_ORA = 60, 19


def cancello(testo, adesso=None):
    """Il messaggio di partenza è ammesso? (ok, motivo). Blocca una stima oltre LIMITE_MIN minuti senza una consegna
    parziale detta, una fine prevista dopo le FINE_ORA (ora locale di l'utente) e una promessa a un orario serale."""
    adesso = adesso or datetime.now().astimezone()
    st = stima_in(testo)
    if SERALE.search(testo or ""):
        return False, "promette un orario serale: la consegna va entro le 19"
    if not st:
        return True, "nessuna stima da giudicare"
    m = st[0]
    if m > LIMITE_MIN and not PARZIALE.search(testo):
        return False, f"stima {m:.0f} min senza consegna parziale: dividi in pezzi sotto {LIMITE_MIN} min"
    fine = adesso.timestamp() + m * 60
    f = datetime.fromtimestamp(fine, adesso.tzinfo)
    if f.date() != adesso.date() or f.hour * 60 + f.minute > FINE_ORA * 60:
        return False, f"finirebbe alle {f:%H:%M}: dopo le {FINE_ORA}"
    return True, f"ok, fine prevista {f:%H:%M}"


def main(a):
    if not a or a[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    if a[0] == "--selftest":
        return selftest()
    if a[0] == "raccogli":
        giorni = int(a[a.index("--giorni") + 1]) if "--giorni" in a else 30
        r = raccogli(giorni)
        if r is None:
            print("un'altra raccolta è già in corso")
            return 0
        nuove, tot, files, con, topics = r
        print(f"{nuove} lavori nuovi, {tot} nel registro ({con} transcript con una stima su {files} guardati, {topics} lavori letti da Topics)")
        return 0
    if a[0] == "cancello" and len(a) >= 2:
        adesso = None
        if "--ora" in a:
            h, mi = a[a.index("--ora") + 1].split(":")
            adesso = datetime.now().astimezone().replace(hour=int(h), minute=int(mi))
        ok, msg = cancello(a[1], adesso)
        print(("OK: " if ok else "BLOCCATO: ") + msg)
        return 0 if ok else 1
    reg = leggi_registro()
    if stantio():  # il registro si aggiorna da solo, in background: chi chiede una correzione non aspetta
        subprocess.Popen([sys.executable, "-I", os.path.abspath(__file__), "raccogli"], stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, start_new_session=True)
    if a[0] == "fattore":
        for t in [None] + sorted({e["tipo"] for e in reg}):
            xs = rapporti(reg, t)
            if len(xs) >= 3:
                print(f"{t or 'tutti':12} n={len(xs):3}  mediana {statistics.median(xs):.2f}×  p80 {p80(xs):.2f}×")
        return 0
    if a[0] == "misura":
        print(tabella_misura(reg))
        return 0
    if a[0] == "correggi" and len(a) >= 2:
        v, msg = correggi(a[1], a[2] if len(a) > 2 else None, reg)
        print(msg)
        return 0 if v else 2
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
