#!/usr/bin/env python3
"""Tetto sui job CI in parallelo di tutto il server fisso, valido per ogni repo.

Perché: il 22/11 alle 22:40 il server aveva 10 runner di 4 repo (topics-app 5, gli altri 5)
con 8 job insieme, 85 Chromium e load a 70 su 16 core: gli e2e cadevano a caso.

Come: ogni runner è un servizio con un utente suo, quindi nessun lock condiviso può fermare gli altri
dall'interno (un hook gira come l'utente del runner e non può mandare segnali ai Listener altrui).
Lo fa questo servizio come root, con lo stesso trucco del posto unico `ci-slot` di armonia-crm: un
Listener in pausa (SIGSTOP) non prende job, che restano in coda su GitHub, dove l'attesa non consuma il
`timeout-minutes` (attendere dentro il job lo consumava). Il Worker di un job in corso non si tocca mai.
  - al più MAX_JOBS runner con un job in corso (il runner di preparazione, leggero, è esente);
  - nessun job nuovo se il load a 1 minuto supera LOAD_CAP;
  - i posti liberi vanno a rotazione ai Listener fermi da più tempo (ROTATE_S), così nessun repo muore di fame;
  - rete di sicurezza: un runner senza job da REAP_GRACE secondi che ha ancora processi (browser,
    server di test) li uccide: sono orfani di un job cancellato o scaduto, dove l'hook di fine non gira.
  - coda di GitHub (07/12): with a read-only token in /etc/ci-governor/github-token a thread reads the queued jobs of
    the org every 30 s (ETag, see QueueWatch) and the paused runner a job is waiting for goes first, within the cap.
    Undo just this part: remove the token file and restart (`rm /etc/ci-governor/github-token; systemctl restart ci-governor`).
Allo stop del servizio tutti i Listener ripartono (ExecStopPost), mai una CI lasciata ferma.

Annullare tutto, un comando: `systemctl disable --now ci-governor` (ExecStopPost riprende ogni Listener).
Tetto più largo/stretto a caldo: drop-in `Environment=CI_MAX_JOBS=N` (o CI_LOAD_CAP) su ci-governor.service, poi restart.
Limite noto (22/11): un solo job pesante può superare il load 24 da solo (un e2e con 4 worker
Playwright, con 4 Chromium pesanti, dà load 28-48): il tetto sul numero di job non lo riduce, serve ridurre i worker di quel job.
NON RIPROVARE `systemctl stop`/`start` al posto di SIGSTOP/SIGCONT (provato e scartato il 23/11, card d7c127ed). Misura su quadra:
workflow_dispatch di specflow-agenti.yml (label fisso-quadra), runner di prova fuori dal governatore, grilletto sul log del
Listener (_diag/Runner_*.log), un job alla volta, nessuna spesa. Dove si ferma il runner e cosa succede al job:

  momento dello stop                                 stop (systemctl)                       SIGSTOP (nello stesso istante)
  job appena ricevuto ("Acknowledging runner         torna in coda e finisce success su     resta in coda ~170 s, poi lo prende
  request", Worker e acquisizione ancora da fare)    un altro runner, tentativo 1           un altro runner, success
                                                     (run 45112218728, stop in 0,46 s)      (run 45112913638)
  job gia' acquisito ("Job request ... received",    PERSO: resta in_progress su un         non provato: il Listener si riprende
  2 s dopo la riga sopra, Worker non ancora vivo)    runner spento, nemmeno un riavvio lo   con SIGCONT e il job prosegue; il caso
                                                     riprende; chiuso solo dal limite di    reale di Zeno (run 45107953165) era
                                                     tempo (run 45113522164, 10 min)        questo, rimasto fermo 10 min

  Da `systemctl start` al job preso (stesso job gia' in coda): 69,0 s, 4,6 s, 65,9 s. Il Listener e' vivo in 0,15-0,19 s: il ritardo
  e' l'assegnazione di GitHub a un runner che torna online, quindi ogni ripartenza costa fino a ~70 s.
Conclusione: prima che il job sia acquisito nessuno dei due meccanismi lo perde; dopo, lo stop lo perde per sempre e SIGSTOP lo
tiene fermo ma recuperabile. Lo stop non toglie il rischio, costa fino a 70 s a ogni ripartenza e complica tutto (elenco delle
unit, stato delle pause, riavvio degli altri script). La cura giusta e' non congelare chi sta prendendo un job: pending_data() e
recent_log() prima della pausa, freeze() dopo (SIGCONT se nel frattempo e' arrivato qualcosa) e la ripresa subito di un Listener
fermo con byte non letti o con un Worker.
Conteggio dei job persi (barra): `~/.topics/agents/jarvis/bin/ci-lost-job-count <ISO UTC>` (API di GitHub, tutti i tentativi).
MEMORIA (13/12): 13:13-13:45Z un job di quadra (run 49111567381, `next dev` a 11 GB) ha riempito RAM e swap: IO al 93%, load 49,
tutta la CI dell'org ferma 45 min. Causa: i tetti delle slice non avevano MemorySwapMax, quindi un cgroup al suo MemoryMax andava in swap
invece di morire. Cura: drop-in 95-memoria-job.conf su ogni *runner@.service (MemoryMax=10G per job, MemorySwapMax=0, OOMPolicy=continue:
muore il processo colpevole, il Listener resta) e qui nessuna ammissione ordinaria con MemAvailable < CI_MEM_MIN_GB o swap usato >
CI_SWAP_MAX_GB (isteresi CI_MEM_MARGIN_GB, vedi mem_gate). Annulla: rm i drop-in 95-memoria-job.conf + daemon-reload, e cp di .bak-20261213.
Prove: `ci-governor --selftest` (logica pura) · `--resume` (riprende tutti) · `--status` (cosa vede, senza toccare niente) · `--dry-run`.
"""
import calendar, fnmatch, json, math, os, re, signal, subprocess, sys, threading, time, urllib.error, urllib.request
from concurrent.futures import ThreadPoolExecutor

MAX_JOBS = int(os.environ.get("CI_MAX_JOBS", "2"))
LOAD_CAP = float(os.environ.get("CI_LOAD_CAP", "24"))
# un Listener ripreso resta sveglio almeno cosi' (o fino al job): GitHub puo' metterci minuti ad assegnargli un job appena ripartito
# (23/11: ripreso alle 02:03:07, rimesso in pausa alle 02:04:20 con il job in coda, load 15 e 2 posti liberi)
ROTATE_S = int(os.environ.get("CI_ROTATE_S", "600"))
REAP_GRACE = int(os.environ.get("CI_REAP_GRACE", "60"))
# un runner che non e' stato svegliato da tanto ha quasi certamente un job in coda su GitHub: passa avanti a tutto
STARVE_S = int(os.environ.get("CI_STARVE_S", "1200"))
# Hysteresis on LOAD_CAP for ordinary admissions: throttled once load1 > LOAD_CAP, free again only at load1 <= LOAD_CAP -
# LOAD_MARGIN. Without it load1 swinging 15.6/17.8 around cap 16 paused and resumed two zenocms runners every 10-20 s
# (12/12 03:34-03:46Z, 1738 pause/resume lines in 24 h, 240 in the worst hour). Urgent/pn- rules keep the plain cap.
LOAD_MARGIN = float(os.environ.get("CI_LOAD_MARGIN", "3"))
# Over the load cap an urgent job admitted for a repo makes the repo's next urgent job wait at most this long (see decide).
# Memory gate (13/12): ordinary admissions stop while MemAvailable < MEM_MIN_GB or swap used > SWAP_MAX_GB, and start
# again only with MEM_MARGIN_GB to spare on both. Swap used is sticky (pages stay swapped after recovery: 4.5 GB at 13:46Z
# with 23 GB available), so its threshold sits well above the resting level.
MEM_MIN_GB = float(os.environ.get("CI_MEM_MIN_GB", "4"))
SWAP_MAX_GB = float(os.environ.get("CI_SWAP_MAX_GB", "6"))
MEM_MARGIN_GB = float(os.environ.get("CI_MEM_MARGIN_GB", "2"))
# Memory pressure gate (20/12): at 00:47Z load hit 230 with MemAvailable/swap not tight enough to trip the gate above, but
# /proc/pressure/memory said some avg10 97.5 and full 79 (thrashing: 6 heavy jobs at once). Ordinary admissions stop while
# some avg10 > PSI_MAX and resume only at or below PSI_MAX - PSI_MARGIN. Missing PSI file = gate off.
PSI_MAX = float(os.environ.get("CI_PSI_MAX", "40"))
PSI_MARGIN = float(os.environ.get("CI_PSI_MARGIN", "20"))
# Low-priority load (01/01/2027): what `offload` sends here runs in this slice at CPUWeight 20 against the 500 of ci.slice, so it
# yields the cores to CI, yet loadavg counts it like everything else. A bench with 16 workers kept load1 over the cap with 2 of 10
# places taken: in 24 h, 463 minutes with places free and every other runner paused, 137 of them with no job at all, while CI
# tasks waited for a core 5% of the time. The gates read the load of everything else. Undo: CI_LOW_SLICE= (empty) in a drop-in.
LOW_SLICE = os.environ.get("CI_LOW_SLICE", "/sys/fs/cgroup/offload.slice")
URGENT_HOLD_S = int(os.environ.get("CI_URGENT_HOLD_S", "120"))
STATE = os.environ.get("CI_GOV_STATE", "/var/lib/ci-governor-served.json")
TICK = float(os.environ.get("CI_TICK", "2"))
# Un Listener congelato con SIGSTOP puo' ricevere un job nel secondo in cui lo si ferma (23/11 03:53:48: zenocms-runner@1 aveva
# appena chiuso un job e riaperto la sessione, GitHub gli ha assegnato `cambi`, il governatore lo ha fermato: il job e' rimasto
# fermo 10 minuti e GitHub lo ha annullato per timeout). Il Worker non c'e' ancora, quindi "worker" non lo vede: lo vede
# il socket (byte arrivati e non letti) e il log del Listener (scrive appena prende un messaggio).
PROBE_WINDOW = int(os.environ.get("CI_PROBE_WINDOW", "90"))   # dopo una pausa, per quanto si cerca un dato arrivato nel socket
PROBE_MAX = int(os.environ.get("CI_PROBE_MAX", "1"))          # riprese per dato arrivato, per ogni pausa (poi resta fermo: dopo la prima e' quasi sempre una risposta vuota)
# The broker's empty long-poll answer is 236-244 bytes; a real message (a job, a label change) is 326 or more (measured
# on 1240 and 120 wakes, 22-25/11). A real one is never held to the probe budget: see wake_on_data().
REAL_MSG_MIN = int(os.environ.get("CI_REAL_MSG_MIN", "300"))
# DATA UNDER HEAVY LOAD (21/12/2026, card 3d0803f9): a real message (326+ bytes) woke a paused Listener even at load1 40+, the
# job then ran on top of the overload (01:42:47 pause, 01:43:02 wake for 328 bytes). Above DATA_LOAD_CAP a data wake waits
# DATA_DEFER_S after the pause (a job assigned to a frozen Listener waits ~10 min before GitHub gives up, measured 23/11),
# then wakes anyway so the job is never lost. Annulla: CI_DATA_LOAD_CAP=100000 nel drop-in, o cp del .bak-20261221.
DATA_LOAD_CAP = float(os.environ.get("CI_DATA_LOAD_CAP", "32"))
DATA_DEFER_S = int(os.environ.get("CI_DATA_DEFER_S", "240"))
HOLD_S = int(os.environ.get("CI_HOLD_S", "12"))               # dopo una ripresa per dato in arrivo non si ferma per 12 s (il Worker parte in 1-3 s)
QUIET_S = int(os.environ.get("CI_QUIET_S", "8"))              # un Listener che ha scritto nel log meno di cosi' fa non si ferma
# An acknowledged job holds its Listener this long even with a silent log (17/12): on 15/12 16:42:50Z hetzner-runner@org
# acknowledged a job, acquirejob answered 503 and the runner retried silently until 16:44:51Z; paused at 16:42:59
# (9 s > QUIET_S) it lost the job (Conflict) and the guard put the old governor back. 120 s HTTP timeout + margin.
ACQUIRE_S = int(os.environ.get("CI_ACQUIRE_S", "150"))
# esenti, nel formato <prefisso>:<n> (es. ci-runner:0 = il servizio del runner di preparazione, leggero)
# GitHub's queue (07/12, card 78ffd8b4). A paused Listener is offline for GitHub, so a job queued for it is never offered
# to it: before this, the only ways back were a message reaching its socket (only if it arrived within ~58 s of the pause,
# while the last long poll was still open), its 10-minute turn in the blind rotation or the 20-minute starvation rule.
# On 07/12 hetzner-runner@org stayed paused 15 and 8 minutes with jobs of zenocms-sdk and two client sites queued,
# 0 jobs running and load 1-3, until a manual SIGCONT. With a read-only token the governor now reads the queue and
# wakes the runner a queued job is waiting for, first, still within the cap. Without the token file nothing changes.
GH_TOKEN_FILE = os.environ.get("CI_GH_TOKEN_FILE", "/etc/ci-governor/github-token")
GH_API = os.environ.get("CI_GH_API", "https://api.github.com")
GH_ORG = os.environ.get("CI_GH_ORG", "armonia")
QUEUE_HOT_S = int(os.environ.get("CI_QUEUE_HOT_S", "30"))        # repos pushed lately or with runs: polled this often
QUEUE_COLD_S = int(os.environ.get("CI_QUEUE_COLD_S", "600"))     # every other private repo of the org
QUEUE_HOT_DAYS = int(os.environ.get("CI_QUEUE_HOT_DAYS", "30"))
QUEUE_STALE_S = int(os.environ.get("CI_QUEUE_STALE_S", "180"))   # an older view of the queue is not trusted: blind rules only
QUEUE_META_S = int(os.environ.get("CI_QUEUE_META_S", "600"))     # repo list and runner labels
# Runner labels re-read sooner when a queued job asks for a booking label (pn-<run>-<attempt>, scripts/ci-permanent-reserve.sh)
# that no runner had at the last read: the booking is added seconds before its jobs queue, and with the labels 10 minutes
# old the booked, paused runners were never matched (11/12, run 48696908665).
QUEUE_LABELS_S = int(os.environ.get("CI_QUEUE_LABELS_S", "30"))
QUEUE_GIVEUP_S = int(os.environ.get("CI_QUEUE_GIVEUP_S", "120"))  # an awake runner not given its job by then: the job is not for it
QUEUE_IGNORE_S = int(os.environ.get("CI_QUEUE_IGNORE_S", "1800"))
# 10/12: the queue watcher spends Attilio's REST quota (5000/h, shared with merges and verifiers). Measured: a cold round
# (empty ETag cache, after every restart) cost 328 real requests, a warm round 18, of which 16 were the jobs of runs
# already going, whose jobs change at every step. Restarts at 04:05, 04:11, 04:12 plus warm rounds every 30 s emptied
# the quota several times in the night. Now the ETag cache survives restarts (CI_QUEUE_CACHE) and the jobs of a run
# of a run already seen are re-read at most every QUEUE_RUNNING_S (a new run is read at once): a queued run's jobs do
# not change until it starts. A run whose updated_at moved (a needs: job or a matrix half entering the queue) is
# re-read at once, so QUEUE_RUNNING_S is only the cap while the run looks unchanged. A warm round then measured 31-36.
QUEUE_RUNNING_S = int(os.environ.get("CI_QUEUE_RUNNING_S", "120"))
QUEUE_CACHE = os.environ.get("CI_QUEUE_CACHE", "/var/lib/ci-governor/etag-cache.json")
# CI_EXEMPT: units the governor never pauses and never counts in MAX_JOBS, "prefix:instance", the instance may be a glob.
# Default: node-0 and the merge lane's runners ci-runner@m1.. (ci-runners.sh N_MERGE_LIGHT). A merge runner is idle most
# of the time, so a governed one would sit paused = offline, and scripts/light-lane.sh only opens the lane on runners
# online AND idle: the lane would never open (the governor pauses exactly the idle runners). They run light jobs only and
# are the lane that brings work to main.
def _exempt_set(spec):
    return {x.strip().replace(":", chr(64)) + ".service" for x in spec.split(",") if x.strip()}
EXEMPT = _exempt_set(os.environ.get("CI_EXEMPT", "ci-runner:0,ci-runner:m*"))
def is_exempt(unit, exempt=None):
    return any(fnmatch.fnmatchcase(unit, pat) for pat in (EXEMPT if exempt is None else exempt))
def governed_units(rs, exempt=None, merge=()):
    """The runners the governor may pause: not exempt, not a merge-lane runner (`merge`, see merge_runner_units) and with a Listener."""
    return {u: r for u, r in rs.items() if not is_exempt(u, exempt) and u not in merge and r["listener"]}


# MERGE LANE NEVER PAUSED (20/12/2026): at 16:17 the node was at load 110 on 16 cores and the governor had paused 3 of the 4
# merge runners (permanent-merge-1/2/3, offline on GitHub). A job that waits more than a few minutes for a paused runner loses it
# and dies without a log (BlobNotFound after exactly 10 min: the "growth" check of #4697 and #4843); every dropped group
# rebuilds all those behind it. The unit-name exemption (CI_EXEMPT ci-runner:m*) is not enough: it breaks as soon as the
# environment overrides CI_EXEMPT, or a runner is moved to the lane by label only (as b-light-1/2 were that day). So a runner
# is also a merge runner when its GitHub name ends in -merge-N or when it carries MERGE_LABEL. Under load the governor pauses
# the other projects' runners (quadra, zenocms) and the PR runners, never these.
MERGE_NAME_RE = re.compile(r"-merge-\d+$")


def is_merge_runner(name, labels=None):
    """True for a runner of the merge lane: GitHub name `<prefix>-merge-N` (ci-runners.sh) or MERGE_LABEL among its labels."""
    return bool(MERGE_NAME_RE.search(name or "")) or bool(MERGE_LABEL and MERGE_LABEL in (labels or ()))


def merge_runner_units(rs, labels_by_name=None):
    """Units of `rs` ({unit: {"listener": pid, ...}}) whose runner (agentName in `.runner`) belongs to the merge lane.
    `labels_by_name` is the watcher's {runner name: labels}; None/empty (no token) leaves only the name rule."""
    out = set()
    for u, r in rs.items():
        if not r.get("listener"):
            continue
        try:
            cfg = json.load(open(os.path.join(os.readlink(f"/proc/{r['listener']}/cwd"), ".runner"), encoding="utf-8-sig"))
        except (OSError, ValueError):
            continue
        name = cfg.get("agentName", "")
        if is_merge_runner(name, (labels_by_name or {}).get(name)):
            out.add(u)
    return out
def lane_split(rs, labels_by_name=None, exempt=None):
    """(governed, merge): what the governor may pause and the merge-lane units it must never pause. The one place main(), --status
    and the selftest take this from, so a test that fails here is the loop failing."""
    merge = merge_runner_units(rs, labels_by_name)
    return governed_units(rs, exempt, merge), merge
LOG = os.environ.get("CI_GOV_LOG", "/var/log/ci-governor.log")
LOADLOG = os.environ.get("CI_LOAD_LOG", "/var/log/ci-load.log")
KEEP_COMM = ("Runner.", "run.sh", "run-helper.sh", "runsvc.sh")
# Per-job cap ON THE NODE, in minutes, by unit prefix (04/12: two gates jobs of topics-app lived 8h20 here after GitHub had
# closed them as failed). GitHub enforces `timeout-minutes` by sending a cancel to the Worker: a Worker that cannot reach
# GitHub (starved, cut off) never gets it and runs forever. Past the cap the governor kills the Worker and everything of
# its job, keeping only the Listener and its parents. topics-app's longest job timeout is 60 (ci.yml 45): 75. Anything
# else: 370, i.e. GitHub's default of 360 for a job without timeout-minutes, plus margin.
JOB_MAX = {k.strip(): float(v) for k, v in (x.split(":") for x in os.environ.get(
    "CI_JOB_MAX", "ci-runner:75,ci-probe-runner:1").split(",") if ":" in x)}
JOB_MAX_DEFAULT = float(os.environ.get("CI_JOB_MAX_DEFAULT", "370"))
# Priority tiers by unit prefix, lower = first (10/12: topics-app kept 6-7 places for hours because a runner of it that
# finished a job was "covered" by the next of its queued jobs and never gave its place up, while client runners waited
# paused). Clients first, then the rest of the org, then topics-app, which also has GitHub's free hosted runners
# (public repo). The node's map lives in the drop-in priorita.conf (CI_PRIORITY). Unknown prefix: CI_PRIORITY_DEFAULT.
PRIORITY = {k.strip(): int(v) for k, v in (x.split(":") for x in os.environ.get(
    "CI_PRIORITY", "ci-runner:2").split(",") if ":" in x)}
PRIORITY_DEFAULT = int(os.environ.get("CI_PRIORITY_DEFAULT", "1"))
# SHED_FIRST (20/12/2026): unit prefixes of the OTHER projects' runners. Over the load cap, when awake idle runners exceed the free
# places, these are paused before the PR runners (ci-runner), whatever their tier. The merge lane is never paused at all.
SHED_FIRST = {x.strip() for x in os.environ.get("CI_SHED_FIRST", "quadra-runner,zenocms-runner").split(",") if x.strip()}
# The runner label of a release's jobs (scripts/light-placement.sh RELEASE_POOL): such a queued job goes first.
RELEASE_LABEL = os.environ.get("CI_RELEASE_LABEL", "permanent-release").lower()
# The merge lane's runner label (ci-runners.sh MERGE_LABEL, ci.yml vars.MERGE_LIGHT_LABEL): a merge group's light job waiting
# for it is urgent like a release, never held back by the load cap (18/12/2026: nothing reached main for hours). Empty: none.
MERGE_LABEL = os.environ.get("CI_MERGE_LABEL", "permanent-merge").lower()


def is_urgent_job(labels):
    """A queued job that must not wait for the load: a release, or a job of topics-app booked on the node with a pn- label
    (merge queue group or push of main, scripts/ci-permanent-reserve.sh). 11/12 23:17-23:52Z: the merge group of #3161
    waited 35 min on pn-48896558510-1 with load1 48 (offload scripts and one e2e of another repo) and 2/5 jobs running."""
    return RELEASE_LABEL in labels or (bool(MERGE_LABEL) and MERGE_LABEL in labels) or any(l.startswith("pn-") for l in labels)


def meminfo_gb():
    m = {}
    for line in open("/proc/meminfo"):
        k, v = line.split(":", 1)
        m[k] = int(v.split()[0]) / 1048576
    return m["MemAvailable"], m["SwapTotal"] - m["SwapFree"]


def psi_memory_some(path="/proc/pressure/memory"):
    """some avg10 of the memory PSI, or None when the kernel does not expose it."""
    try:
        for line in open(path):
            if line.startswith("some "):
                return float(dict(kv.split("=") for kv in line.split()[1:])["avg10"])
    except (OSError, KeyError, ValueError):
        pass
    return None


def running_outside(low=LOW_SLICE, root="/sys/fs/cgroup", proc="/proc"):
    """Tasks running or in disk wait outside the `low` slice, what loadavg counts; None when `low` is empty (loadavg is right as it is)."""
    try:
        with open(low + "/cgroup.events") as f:
            if "populated 1" not in f.read():
                return None
    except OSError:                                 # no such slice here, or the gate is turned off (empty `low`)
        return None
    n = -1 if proc == "/proc" else 0                # this thread runs while it counts
    for d, sub, files in os.walk(root):
        sub[:] = [x for x in sub if os.path.join(d, x) != low]
        if "cgroup.threads" not in files:
            continue
        try:
            with open(os.path.join(d, "cgroup.threads")) as f:
                tids = f.read().split()
        except OSError:
            continue
        for t in tids:
            try:
                with open(f"{proc}/{t}/stat", "rb") as f:
                    stat = f.read()
            except OSError:                         # ended meanwhile
                continue
            n += stat[stat.rfind(b")") + 2:][:1] in (b"R", b"D")
    return max(n, 0)


def gate_load(load1, state, now, sample=running_outside, every=5.0):
    """load1 as CI feels it: the kernel's 1-minute average (one sample every 5 s) without the tasks of LOW_SLICE, never above load1.
    `state` (dict modified here) starts from load1: after a restart, or when offload starts, the gate is first as strict as before."""
    if now - state.get("at", 0) >= every:
        n = sample()
        if n is None:
            state.clear()
        elif "avg" not in state:
            state.update(avg=load1, at=now)
        else:
            keep = math.exp((state["at"] - now) / 60)
            state.update(avg=state["avg"] * keep + n * (1 - keep), at=now)
    return min(load1, state.get("avg", load1))


def mem_gate(avail_gb, swap_gb, state, min_gb=MEM_MIN_GB, swap_max=SWAP_MAX_GB, margin=MEM_MARGIN_GB,
             psi=None, psi_max=PSI_MAX, psi_margin=PSI_MARGIN):
    """True = memory tight, no ordinary admissions. Hysteresis kept in `state` (dict modified here).
    `psi` is memory PSI some avg10 (None = unknown, ignored): it catches thrashing the GB thresholds miss."""
    psi_hot = psi is not None and psi > psi_max
    psi_cool = psi is None or psi <= psi_max - psi_margin
    if avail_gb < min_gb or swap_gb > swap_max or psi_hot:
        state["tight"] = True
    elif avail_gb >= min_gb + margin and swap_gb <= swap_max - margin and psi_cool:
        state["tight"] = False
    return state.get("tight", False)


def tier_of(unit, table=None, default=None):
    table = PRIORITY if table is None else table
    return table.get(unit.split("@", 1)[0], PRIORITY_DEFAULT if default is None else default)


def job_limit_s(unit, table=None, default=None):
    """Seconds a job of this unit may live on the node: the cap of the longest matching prefix before '@'."""
    table = JOB_MAX if table is None else table
    prefix = unit.split("@", 1)[0]
    return 60 * (table.get(prefix, JOB_MAX_DEFAULT if default is None else default))


def decide(runners, load1, now, last_awake, max_jobs=MAX_JOBS, load_cap=LOAD_CAP, rotate_s=ROTATE_S, extra=0, served=None,
           starve_s=STARVE_S, granted=None, wanted=None, covered=None, tier=None, urgent=None, held=None,
           hold_s=URGENT_HOLD_S, cap_state=None, margin=LOAD_MARGIN, mem_tight=False, shed_first=None):
    """runners: {unit: {"worker": bool, "stopped": bool, "pending": bool, "hold": bool}} (solo i non esenti con un Listener;
    pending e hold facoltativi).
    extra: suite Playwright lanciate a mano sul server con systemd-run (agenti): non sono job di un runner e
    non si fermano, ma pesano come un job e occupano un posto.
    served: quando ogni runner e' stato ripreso l'ultima volta (resta anche dopo la pausa): il turno va a chi
    aspetta da piu' tempo, senza di lui gli stessi due runner prendevano sempre i posti (22/11, CI di topics-app in coda 1 h 30).
    FAME (22/11: i job di una PR di zenocms in coda 1 h 13 mentre il tetto, il load e le suite a mano degli agenti
    occupavano sempre i posti): un runner fermo da piu' di starve_s secondi senza essere servito ha quasi certamente un
    job in coda su GitHub (il server non lo vede: nessun token). Passa avanti: prende un posto anche con il load sopra
    la soglia e anche con le suite a mano, ma sempre entro max_jobs JOB DI RUNNER insieme, uno alla volta, il piu' vecchio
    per primo, fra tutti i repo. `granted` (insieme modificato qui) tiene a mente chi e' stato ammesso cosi': finche' non
    cede il turno per rotazione, il tetto normale non lo ferma.
    QUEUE (07/12): `wanted` = paused runners a job queued on GitHub is waiting for (match_queue(), oldest job first),
    `covered` = awake idle runners a queued job is waiting for (GitHub hands it over within ~20 s). Both come only from a
    fresh view of the queue; None = unknown, and then everything works as before. A wanted runner takes the first free
    place; if there is none, an awake idle runner nobody is waiting for gives its place up (it was woken blind). A covered
    runner is never paused by the rotation. The cap does not move: places are still max_jobs, and the load cap still holds.
    TIER (10/12): `tier(unit)` -> int, lower first. Wanted runners are served by tier, then job age; a covered awake idle
    runner (its own repo has the next job queued) gives its place up to a wanted runner of a better tier, never the
    other way round. A Worker is never touched: a better tier only gets the next place that frees. None = one tier.
    RELEASE (10/12): `urgent` = units a queued job labelled RELEASE_LABEL waits for (a PR being shipped, see
    scripts/light-placement.sh). They rank first WITHIN their own tier (17/12: before, at -1, they beat every tier, and
    the client runners of practice-flows, tier 0, gave their place up to topics-app's merge queue, tier 2): a better
    tier never gives its place up to them, nor waits behind them for the next free place. Since 11/12 (merge queue,
    pn- booking labels too, see is_urgent_job) they ignore the LOAD cap: load from outside the runners (offload scripts)
    must not hold every merge on main. MAX_JOBS still holds.
    HELD (12/12, verifier of #3195): `held` {unit: admitted_at} (dict modified here) = urgent units admitted over the load
    cap. Over the cap a repo gets ONE urgent admission at a time: a wanted urgent unit waits while another unit of its repo
    is in `held`, by either path (urgent loop or the ordinary wake loop). An entry ends when its unit is paused idle or
    after hold_s seconds, so the next shard waits at most hold_s (no starvation), and only urgent admissions count: a PR
    job of the same repo on a light runner never blocks the merge queue.
    HYSTERESIS (12/12): `cap_state` (dict modified here, None = plain cap) remembers whether ordinary admissions are
    throttled: on above load_cap, off only at load1 <= load_cap - margin. Only `slots` uses it; the urgent rules,
    starvation and JOB IN MANO keep reading load1 against the plain cap, so a pn- job is woken exactly as before.
    Ritorna (da_fermare, da_riprendere). Pura a parte `granted` e `held`: niente I/O, provata da --selftest."""
    granted = granted if granted is not None else set()
    held = held if held is not None else {}
    tier = tier or (lambda u: 0)
    if urgent:
        base, urgent = tier, set(urgent)
        tier = lambda u: base(u) - 0.5 if u in urgent else base(u)   # first in its own tier, never above a better one
    # JOB IN MANO: un Listener fermo che ha un Worker, o che ha dati non letti (r["pending"]: il job gli e' arrivato mentre lo si
    # fermava), va ripreso subito e senza guardare i posti: il job e' gia' assegnato da GitHub e fermo il Listener lo perde.
    # Un Listener sveglio con dati in arrivo o riletto da poco (pending) o appena ripreso (hold) non si ferma in questo giro.
    stuck = [u for u, r in runners.items() if r["stopped"] and (r["worker"] or r.get("pending"))]
    pinned = [u for u, r in runners.items() if not r["stopped"] and not r["worker"] and (r.get("pending") or r.get("hold"))]
    active = [u for u, r in runners.items() if r["worker"]]
    idle = [u for u, r in runners.items() if not r["worker"]]
    busy = len(active) + extra
    if cap_state is None:
        throttled = load1 > load_cap
    else:
        if load1 > load_cap:
            cap_state["throttled"] = True
        elif load1 <= load_cap - margin:
            cap_state["throttled"] = False
        throttled = cap_state.get("throttled", False)
    throttled = throttled or mem_tight          # MEMORY (13/12): same effect as the load cap on ordinary admissions
    slots = min(max_jobs, busy) if throttled else max_jobs
    free = max(slots - busy, 0)
    if not active:                  # almeno un job di runner alla volta passa sempre: le suite a mano non affamano la CI
        free = max(free, 1)
    awake = [u for u in idle if not runners[u]["stopped"] and u not in pinned]
    stopped = [u for u in idle if runners[u]["stopped"] and u not in stuck]
    free = max(free - len(pinned) - len([u for u in stuck if u in idle]), 0)   # occupano un posto: stanno per prendere un job
    # who took a job or was paused is no longer an admission; one pinned (writing its log right after the wake) still is
    granted &= set(awake) | set(pinned)
    free = max(free - len([u for u in awake if u in granted]), 0)
    for x in list(held):            # a hold ends after hold_s, or when its unit is paused without a job
        if now - held[x] >= hold_s or x not in runners or (runners[x]["stopped"] and x not in stuck):
            del held[x]
    over = urgent and load1 > load_cap
    prefix = lambda u: u.split("@", 1)[0]
    blocked = lambda u: over and u in urgent and any(prefix(x) == prefix(u) for x in held if x != u)
    queue_known = wanted is not None
    covered = set(covered or ())
    wanted = sorted([u for u in (wanted or ()) if u in stopped], key=tier)   # stable: job age within a tier
    # chi è sveglio da troppo e ha altri in attesa cede il posto (not one a queued job is waiting for)
    stale = [u for u in awake if now - last_awake.get(u, now) >= rotate_s and stopped and u not in covered]
    keep_awake = [u for u in awake if u not in stale and u not in granted]
    stop = list(stale)
    if len(keep_awake) > free:                       # più svegli dei posti: fermo i più recenti (a covered one stays)
        shed = SHED_FIRST if shed_first is None else shed_first      # other projects' runners are the first to go
        keep_awake.sort(key=lambda u: (u not in covered, u.split("@", 1)[0] in shed, last_awake.get(u, now)))
        stop += keep_awake[free:]
        keep_awake = keep_awake[:free]
    # a queued job waits for a paused runner and no place is free: an awake idle runner nobody waits for gives its place up,
    # the one awake longest first (it had its chance). One woken for starvation counts too: it was woken blind.
    short = len(wanted) - max(free - len(keep_awake), 0)
    if short > 0:
        best = tier(wanted[0])
        # nobody waits for it, or only a job of a worse tier than the best wanted one: the worst tier gives up first
        # over the load cap an urgent runner admitted earlier (granted, same repo as a waiting urgent job) keeps its place:
        # pausing it for its sibling shard would just swap them every tick
        hot = {x.split("@", 1)[0] for x in (urgent or ())} if load1 > load_cap else set()
        spare = sorted([u for u in awake if u not in stop and (u not in covered or tier(u) > best)
                        and not (u in granted and u.split("@", 1)[0] in hot)],
                       key=lambda u: (-tier(u), u in covered, last_awake.get(u, now), u))
        for u in spare[:short]:
            stop.append(u)
            if u in keep_awake:
                keep_awake.remove(u)
            else:                                    # admitted for starvation: its place had been taken off `free`
                granted.discard(u)
                free += 1
    cont = []
    room = free - len(keep_awake)
    if room > 0:                                    # chi ha un job in coda, poi i fermi da più tempo (mai svegliati = 0)
        served = served or {}
        rest = sorted([u for u in stopped + [s for s in stale if s not in stopped] if u not in wanted],
                      key=lambda u: (tier(u), served.get(u, 0), u))
        for u in wanted + rest:
            if u in stale:
                continue                            # appena ceduto: il turno è degli altri
            if room == 0:
                break
            if blocked(u):
                continue                            # one urgent admission per repo over the load cap
            if over and u in urgent:
                held[u] = now
            cont.append(u); room -= 1
    # fame: il piu' vecchio fra i fermi da piu' di starve_s passa avanti, entro max_jobs job di runner
    served = served or {}
    starving = sorted([u for u in stopped if u not in cont and now - served.get(u, now) >= starve_s],
                      key=lambda u: (served.get(u, now), u))
    awake_now = len([u for u in awake if u not in stop]) + len(cont)
    # with a fresh view of the queue starvation is not guessed: a runner nobody's job waits for is not starving, and a
    # blind admission would only be given up again for the next queued job (07/12 21:09: wake, pause, wake every 4 s)
    if starving and not cont and not queue_known and len(active) + awake_now < max_jobs:
        cont.append(starving[0]); granted.add(starving[0])
    # URGENT past the load cap: ONE urgent job at a time per repo (unit prefix), under max_jobs counting every place
    # taken (running, awake, pinned, stuck idle with a job arriving). Four shards woken together at load 85 on 16 cores
    # all timed out (11/12 00:19Z); one at a time keeps the merge queue moving without piling on the load.
    # Inside the hysteresis band (throttled, load1 <= load_cap) urgent units get the places the plain cap gave them:
    # same max_jobs count, no per-repo hold (there was none under the cap).
    band = urgent and throttled and load1 <= load_cap
    if over or band:
        taken = len(active) + extra + len([u for u in awake if u not in stop]) + len(cont) + len(pinned) \
            + len([u for u in stuck if not runners[u]["worker"]])
        for u in wanted:
            if u not in urgent or u in cont or taken >= max_jobs:
                continue
            if blocked(u):
                continue
            cont.append(u); granted.add(u); taken += 1
            if over:
                held[u] = now
    return stop, stuck + cont


def wake_on_data(nbytes, since_pause, probes, probe_window=PROBE_WINDOW, probe_max=PROBE_MAX, real_min=REAL_MSG_MIN,
                 queue_known=False, load1=0.0, data_load_cap=DATA_LOAD_CAP, defer_s=DATA_DEFER_S):
    """Does data waiting in a paused Listener's socket wake it? A real message always does; the empty long-poll answer
    only once per pause and inside the probe window, or every paused Listener would wake each minute for nothing.
    QUEUE KNOWN (12/12, verifier of #3227): with a fresh view of GitHub's queue the empty answer never wakes. It carries
    no job by size (236-244 bytes), and a job queued for a paused runner is woken by the queue rule within one poll
    (QUEUE_HOT_S). The probe woke every runner ~40 s after each pause, and over the load cap decide() paused it again
    12 s later: 374 of 482 data wakes in 24 h (11-12/12) were empty answers, 303 re-paused within a minute."""
    if not nbytes:
        return False
    if load1 > data_load_cap and since_pause < defer_s:
        return False                        # overloaded node: the data waits, see DATA_LOAD_CAP
    if nbytes >= real_min:
        return True
    return not queue_known and since_pause <= probe_window and probes < probe_max


def yielding(units, wanted, urgent, tier):
    """YIELD (15/12): the units that give their place up between two jobs, because a runner of a better tier waits for one.
    GitHub hands an awake runner its next job about 1 s after the last one (Runner_ log 11:45:47 -> 11:45:48Z), always
    inside QUIET_S, so a worse-tier runner chaining jobs never looked free to decide() and kept its place: practice-flows
    (tier 0) waited 11:33-12:42Z behind four topics-app runners (tier 2). For these units only a job being taken
    (taking_job) holds them, not any fresh log line. Only the tier counts (17/12): an urgent unit (pn-, release) of a worse
    tier yields too, and an urgent wanted unit makes nobody of a better tier yield. Before, urgent ranked -1, so the
    client runners (tier 0) yielded to topics-app's merge queue (tier 2) and its runners never yielded to them.
    No view of the queue, or nobody waiting: nobody yields and everything works as before."""
    best = min((tier(w) for w in (wanted or ())), default=None)
    return {u for u in units if best is not None and tier(u) > best}


def match_queue(jobs, runners, ident, absorbed=(), by_unit=None):
    """Which runner each job queued on GitHub is waiting for. jobs: [(repo, labels, private)] oldest first, repo
    "owner/name" and labels lowercase. runners: {unit: {"worker", "stopped"}} with a Listener (exempt ones too: they take
    jobs as well). ident: {unit: (scope, labels)}, scope "org" (any private repo of the org: the Default group refuses
    public ones) or "owner/name"; labels lowercase, frozenset. A job goes to a runner whose labels contain all of its own:
    an idle awake one if there is one (GitHub gives it the job by itself), else a paused one, one runner per job.
    absorbed: units whose job started after the view was taken; each one consumes the first job it could have run, or that
    job, already gone from GitHub, would wake a second runner for nothing.
    A job may carry its GitHub id as a 4th item; `by_unit` (dict, filled here) then says which job each unit was given.
    Returns (wanted, covered): wanted = paused units to wake, in job order; covered = awake idle units a job waits for."""
    taken, wanted, covered = set(), [], set()
    fits = lambda u, repo, labels, private: u in ident and (ident[u][0] == repo or (ident[u][0] == "org" and private)) and labels <= ident[u][1]
    jobs = list(jobs)
    for u in absorbed:
        i = next((k for k, job in enumerate(jobs) if fits(u, *job[:3])), None)
        if i is not None:
            jobs.pop(i)
    for job in jobs:
        repo, labels, private = job[:3]
        cands = sorted(u for u in ident if u in runners and u not in taken and not runners[u]["worker"]
                       and fits(u, repo, labels, private))
        awake = [u for u in cands if not runners[u]["stopped"]]
        pick = (awake or cands or [None])[0]
        if pick is None:
            continue
        taken.add(pick)
        (covered.add(pick) if awake else wanted.append(pick))
        if by_unit is not None and len(job) > 3:
            by_unit[pick] = job[3]
    return wanted, covered


def runner_ident(listener, labels_by_name, org=GH_ORG):
    """(scope, labels) of the runner whose Listener is `listener`, from `.runner` in its folder; None if unknown."""
    try:
        cfg = json.load(open(os.path.join(os.readlink(f"/proc/{listener}/cwd"), ".runner"), encoding="utf-8-sig"))
    except (OSError, ValueError):
        return None
    labels = labels_by_name.get(cfg.get("agentName", ""))
    path = cfg.get("gitHubUrl", "").rstrip("/").split("github.com/", 1)[-1].lower()
    if labels is None or not path:
        return None
    return ("org" if path == org.lower() else path), labels


class QueueWatch(threading.Thread):
    """Polls GitHub for queued jobs in a thread of its own, so a slow API never holds the 2 s loop. Conditional requests
    (ETag): a 304 does not count against the rate limit, so ~35 hot repos every 30 s and ~95 cold ones every 10 minutes
    cost a few hundred real requests an hour. `fetch(path, etag) -> (status, etag, body, next_path)` is injectable for the
    selftest. view() = (time of the last full round, [(repo, labels, private)] oldest first) or None."""

    def __init__(self, token=None, fetch=None, clock=time.time, org=GH_ORG, extra_repos=(), cache_file=None):
        super().__init__(daemon=True)
        self.token, self.org, self.clock = token, org, clock
        self.fetch = fetch or self._http
        self.cache = {}                                  # path -> (etag, parsed body)
        self.repos = {}                                  # "owner/name" -> {"private", "hot_until", "next"}
        self.found = {}                                  # "owner/name" -> [(created_at, labels, private)]
        self.labels = {}                                 # runner name -> frozenset of lowercase labels
        self.extra_repos = set(extra_repos)              # repos of repo-scoped runners: always polled as hot
        self.meta_at = 0.0
        self.labels_at = 0.0
        self.snapshot = None
        self.lock = threading.Lock()
        self.err_at = 0.0
        self.seen_at = {}                                # cache path -> time last asked
        self.jobs_at = {}                                # jobs path of an in-progress run -> time last read
        self.jobs_upd = {}                               # jobs path -> the run's updated_at when its jobs were read
        self.cache_file = cache_file
        if cache_file:
            try:
                self.cache = {k: tuple(v) for k, v in json.load(open(cache_file)).items()}
            except (OSError, ValueError):
                pass

    def save_cache(self):
        if not self.cache_file:
            return
        try:
            os.makedirs(os.path.dirname(self.cache_file), exist_ok=True)
            tmp = self.cache_file + ".tmp"
            with open(tmp, "w") as f:
                json.dump(self.cache, f)
            os.replace(tmp, self.cache_file)
        except OSError:
            pass

    def _http(self, path, etag):
        req = urllib.request.Request(GH_API + path, headers={
            "Authorization": "Bearer " + self.token, "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "ci-governor", **({"If-None-Match": etag} if etag else {})})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                nxt = re.search(r'<https://[^/]+(/[^>]+)>;\s*rel="next"', r.headers.get("Link", ""))
                return r.status, r.headers.get("ETag"), json.loads(r.read() or b"null"), nxt and nxt.group(1)
        except urllib.error.HTTPError as e:
            return e.code, None, None, None

    def get(self, path):
        """Parsed body of every page, from the cache on 304. Raises on anything else, so a round never trusts a hole."""
        out, nxt = [], path
        while nxt:
            self.seen_at[nxt] = self.clock()
            etag, body, after = self.cache.get(nxt, (None, None, None))
            st, new_etag, data, new_after = self.fetch(nxt, etag)
            if st == 200:
                body, after = data, new_after
                self.cache[nxt] = (new_etag, body, after)
            elif st != 304 or etag is None:
                raise RuntimeError(f"GitHub {st} su {nxt}")
            out.append(body)
            nxt = after
        return out

    def refresh_meta(self, now):
        repos = {}
        for page in self.get(f"/orgs/{self.org}/repos?type=all&per_page=100"):
            for r in page or []:
                if r.get("archived"):
                    continue
                name = r["full_name"].lower()
                pushed = calendar.timegm(time.strptime(r["pushed_at"], "%Y-%m-%dT%H:%M:%SZ")) if r.get("pushed_at") else 0
                old = self.repos.get(name, {})
                repos[name] = {"private": bool(r.get("private")), "next": old.get("next", 0),
                               "hot_until": max(old.get("hot_until", 0), pushed + QUEUE_HOT_DAYS * 86400)}
        for name in self.extra_repos:
            repos.setdefault(name, {"private": True, "next": 0, "hot_until": 0})["hot_until"] = float("inf")
        with self.lock:
            self.repos, self.meta_at = repos, now
            self.found = {k: v for k, v in self.found.items() if k in repos}
        self.refresh_labels(now)

    def refresh_labels(self, now):
        labels = {}
        for path in [f"/orgs/{self.org}/actions/runners?per_page=100"] + [f"/repos/{r}/actions/runners?per_page=100" for r in sorted(self.extra_repos)]:
            for page in self.get(path):
                for rn in (page or {}).get("runners", []):
                    # exactly the labels GitHub lists: a runner registered with --no-default-labels has no
                    # `self-hosted`, and GitHub never gives it a `[self-hosted, fisso-x]` job (one queued 3 h, 07/12)
                    labels[rn["name"]] = frozenset(x["name"].lower() for x in rn.get("labels", []))
        with self.lock:
            self.labels, self.labels_at = labels, now

    def poll_repo(self, name, info):
        """Jobs of this repo waiting for a runner: in queued runs and in runs already going (a matrix half started)."""
        jobs = []
        for status in ("queued", "in_progress"):
            for page in self.get(f"/repos/{name}/actions/runs?status={status}&per_page=100"):
                for run in (page or {}).get("workflow_runs", []):
                    jpath = f"/repos/{name}/actions/runs/{run['id']}/jobs?filter=latest&per_page=100"
                    now = self.clock()
                    upd = run.get("updated_at")
                    if (jpath in self.cache and now - self.jobs_at.get(jpath, 0) < QUEUE_RUNNING_S
                            and upd == self.jobs_upd.get(jpath)):
                        self.seen_at[jpath] = now
                        pages = [self.cache[jpath][1]]   # last view, a page is enough: the cap is per run, not per page
                    else:
                        pages = self.get(jpath)
                        self.jobs_at[jpath] = now
                        self.jobs_upd[jpath] = upd
                    for jp in pages:
                        for j in (jp or {}).get("jobs", []):
                            if j.get("status") == "queued":
                                jobs.append((j.get("created_at") or "", j.get("id"), frozenset(x.lower() for x in j.get("labels", [])), info["private"]))
        return jobs

    def round(self):
        now = self.clock()
        if now - self.meta_at >= QUEUE_META_S:
            self.refresh_meta(now)
        due = [(n, i) for n, i in self.repos.items() if now >= i["next"]]
        def one(ni):
            try:
                return ni[0], ni[1], self.poll_repo(*ni)
            except Exception as e:                       # noqa: BLE001 - one repo (deleted, renamed) must not blind the rest
                return ni[0], ni[1], e
        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(one, due))
        failed = [r for r in results if isinstance(r[2], Exception)]
        if failed and len(failed) * 2 >= len(results):
            raise failed[0][2]                           # most of the round failed (token, rate limit, outage): not a view
        with self.lock:
            for name, info, jobs in results:
                if isinstance(jobs, Exception):
                    info["next"] = now + QUEUE_HOT_S     # keep its last view, retry soon
                    continue
                self.found[name] = jobs
                if jobs:                                 # a repo with jobs waiting stays hot for an hour
                    info["hot_until"] = max(info["hot_until"], now + 3600)
                info["next"] = now + (QUEUE_HOT_S if info["hot_until"] > now else QUEUE_COLD_S)
            allj = sorted(((c, n, jid, lab, pv) for n, js in self.found.items() for c, jid, lab, pv in js), key=lambda x: (x[0], x[1], x[2] or 0))
            self.snapshot = (now, [(n, lab, pv, jid) for c, n, jid, lab, pv in allj])
            # jobs of finished runs are never asked again: dropped after an hour unseen, so the file does not grow
            self.cache = {k: v for k, v in self.cache.items() if "/jobs?" not in k or now - self.seen_at.get(k, now) < 3600}
        if now - self.labels_at >= QUEUE_LABELS_S and self.unknown_booking():
            self.refresh_labels(now)
        self.save_cache()

    def unknown_booking(self):
        """A queued job asks for a pn- booking label that no runner had at the last read of the labels."""
        with self.lock:
            known = set().union(*self.labels.values()) if self.labels else set()
            jobs = [lab for js in self.found.values() for _c, _id, lab, _pv in js]
        return any(l.startswith("pn-") and l not in known for lab in jobs for l in lab)

    def view(self):
        with self.lock:
            return self.snapshot, dict(self.labels)

    def run(self):
        while True:
            t0 = self.clock()
            try:
                self.round()
            except Exception as e:                       # noqa: BLE001 - the loop must survive any API hiccup
                if t0 - self.err_at > 600:
                    self.err_at = t0
                    log(f"coda di GitHub non letta ({e}): restano le regole senza coda")
            time.sleep(max(5.0, QUEUE_HOT_S - (self.clock() - t0)))


def read_token(path=GH_TOKEN_FILE):
    try:
        return open(path).read().strip() or None
    except OSError:
        return None


def runner_repos(rs, org=GH_ORG):
    """Repos of the repo-scoped runners on the node (from `.runner`): polled as hot whatever their last push."""
    out = set()
    for r in rs.values():
        if not r.get("listener"):
            continue
        try:
            cfg = json.load(open(os.path.join(os.readlink(f"/proc/{r['listener']}/cwd"), ".runner"), encoding="utf-8-sig"))
        except (OSError, ValueError):
            continue
        path = cfg.get("gitHubUrl", "").rstrip("/").split("github.com/", 1)[-1].lower()
        if "/" in path:
            out.add(path)
    return out


def queue_wants(watch, rs, gov, now, worker_since, seen=None, ignored=None, stale_s=QUEUE_STALE_S,
                giveup_s=QUEUE_GIVEUP_S, ignore_s=QUEUE_IGNORE_S, ident=None, urgent=None):
    """(wanted, covered, n_jobs) from the watcher's last view, or (None, None, None) when there is no fresh one.
    GIVE UP (07/12 21:09): a job queued 3 h that GitHub never handed to the awake runner it seemed to fit (its labels were
    not really all there) made the governor wake that runner and pause another every few seconds. A job an awake runner
    has been waiting for since more than giveup_s is ignored for ignore_s: GitHub would have given it over in ~20 s.
    `seen` {job id: since when an awake runner waits for it} and `ignored` {job id: until when} live in the caller.
    `urgent` (set, filled here when given): the units matched to a job carrying RELEASE_LABEL, for decide()."""
    if watch is None:
        return None, None, None
    snap, labels = watch.view()
    if not snap or now - snap[0] > stale_s:
        return None, None, None
    seen = {} if seen is None else seen
    ignored = {} if ignored is None else ignored
    for jid in [j for j, t in ignored.items() if t <= now]:
        ignored.pop(jid)
    jobs = [j for j in snap[1] if len(j) < 4 or j[3] not in ignored]
    live = {u: r for u, r in rs.items() if r.get("listener")}
    if ident is None:
        ident = {u: i for u, i in ((u, runner_ident(r["listener"], labels)) for u, r in live.items()) if i}
    absorbed = [u for u, t in worker_since.items() if t >= snap[0]]
    by_unit = {}
    wanted, covered = match_queue(jobs, live, ident, absorbed, by_unit)
    if urgent is not None:
        urgent.clear()
        rel = {j[3] for j in jobs if len(j) > 3 and is_urgent_job(j[1])}
        urgent.update(u for u, jid in by_unit.items() if jid in rel and u in gov)
    waited = {by_unit[u] for u in covered if by_unit.get(u) is not None}
    for jid in list(seen):
        if jid not in waited:
            seen.pop(jid)
    for jid in waited:
        if now - seen.setdefault(jid, now) > giveup_s:
            ignored[jid] = now + ignore_s
            seen.pop(jid)
            log(f"job {jid} in coda che nessun runner prende da {int(giveup_s)} s: ignorato per {int(ignore_s / 60)} min")
    return [u for u in wanted if u in gov], {u for u in covered if u in gov}, len(jobs)


# @covers GATE-31, GATE-38 (wired in gates-2 by scripts/ci-pr-jobs.test.ts)
def selftest():
    st = {}
    assert mem_gate(10, 1, st) is False and mem_gate(3.5, 1, st) is True and mem_gate(5, 1, st) is True
    assert mem_gate(6.5, 1, st) is False and mem_gate(10, 6.5, st) is True and mem_gate(10, 4.5, st) is True
    assert mem_gate(10, 3.9, st) is False
    # 20/12 00:47Z: RAM and swap look fine-ish but PSI some avg10 97.5 (thrashing) must close the gate, and reopen only with margin
    st = {}
    assert mem_gate(10, 3.9, st, psi=97.5) is True
    assert mem_gate(10, 3.9, st, psi=30.0) is True       # inside the hysteresis band (> 40 - 20)
    assert mem_gate(10, 3.9, st, psi=15.0) is False
    assert mem_gate(10, 3.9, {}, psi=None) is False       # no PSI file: gate behaves as before
    rs = {"a@1": {"worker": True, "stopped": False}, "a@2": {"worker": False, "stopped": False}}
    stop, cont = decide(rs, 1.0, 1000.0, {"a@2": 0}, max_jobs=5, load_cap=16, mem_tight=True, cap_state={})
    assert "a@2" in stop, (stop, cont)
    global LOG
    LOG = os.devnull                                 # a selftest run as root on the node must not write the real log
    R = lambda w, s: {"worker": w, "stopped": s}
    D = lambda *a, **k: decide(*a, max_jobs=3, load_cap=20, rotate_s=20, **k)   # indipendenti dai default di ambiente
    # 3 job in corso, tetto 3: tutti i liberi fermi
    st, co = D({"a": R(1, 0), "b": R(1, 0), "c": R(1, 0), "d": R(0, 0), "e": R(0, 1)}, 5, 100, {"d": 100})
    assert st == ["d"] and co == [], (st, co)
    # 2 in corso: un posto, parte il fermo da più tempo
    st, co = D({"a": R(1, 0), "b": R(1, 0), "d": R(0, 1), "e": R(0, 1)}, 5, 100, {}, served={"d": 50, "e": 10})
    assert st == [] and co == ["e"], (st, co)
    # load sopra il tetto: nessuna ammissione anche con posti
    st, co = D({"a": R(1, 0), "d": R(0, 1)}, 30, 100, {})
    assert st == [] and co == [], (st, co)
    # sveglio da troppo con altri in coda: cede e il turno va a un altro
    st, co = D({"a": R(1, 0), "b": R(1, 0), "d": R(0, 0), "e": R(0, 1)}, 5, 100, {"d": 70, "e": 10})
    assert st == ["d"] and co == ["e"], (st, co)   # d cede, il posto passa subito a e
    # senza nessuno in coda, lo sveglio resta sveglio (nessuna rotazione a vuoto)
    st, co = D({"a": R(1, 0), "b": R(1, 0), "d": R(0, 0)}, 5, 100, {"d": 10})
    assert st == [] and co == [], (st, co)
    # una suite lanciata a mano occupa un posto: 2 posti liberi invece di 3
    st, co = D({k: R(0, 1) for k in "abcde"}, 1, 100, {}, extra=1)
    assert len(co) == 2, co
    # due suite a mano e nessun job di runner: ne passa comunque uno (22/11: 9 Listener fermi, run in coda da 45 minuti)
    st, co = D({k: R(0, 1) for k in "abcde"}, 40, 100, {}, extra=3)
    assert len(co) == 1, co
    # rotazione: con un solo posto il turno va a chi e' stato servito piu' tempo fa, non sempre agli stessi
    st, co = D({"a": R(0, 1), "b": R(0, 1), "c": R(0, 1)}, 1, 100, {}, extra=2, served={"a": 90, "b": 50, "c": 10})
    assert co == ["c"], co
    # FAME: un job in coda da 21 minuti (runner fermo da 21 min) con il load a 30 parte, anche con 1 job in corso
    N = 100000
    S = lambda **k: dict(max_jobs=2, load_cap=24, starve_s=1200, rotate_s=20, **k)
    g = set()
    st, co = decide({"a": R(1, 0), "z": R(0, 1), "y": R(0, 1)}, 30, N, {}, served={"z": N - 21 * 60, "y": N - 60}, granted=g, **S())
    assert co == ["z"] and g == {"z"} and st == [], (st, co, g)
    # lo stesso a 19 minuti: sopra soglia non parte niente
    g = set()
    st, co = decide({"a": R(1, 0), "z": R(0, 1)}, 30, N, {}, served={"z": N - 19 * 60}, granted=g, **S())
    assert co == [] and not g, (st, co)
    # le suite a mano da sole non lo bloccano (due stack di un agente, nessun job di runner)
    g = set()
    st, co = decide({"z": R(0, 1), "y": R(0, 1)}, 30, N, {}, served={"z": N - 25 * 60, "y": N - 30}, granted=g, extra=2, **S())
    assert co == ["z"], (st, co)
    # ma mai oltre max_jobs job di runner: con 2 in corso non parte
    g = set()
    st, co = decide({"a": R(1, 0), "b": R(1, 0), "z": R(0, 1)}, 5, N, {}, served={"z": N - 40 * 60}, granted=g, **S())
    assert co == [], (st, co)
    # il piu' vecchio per primo, uno alla volta, fra tutti i repo
    g = set()
    st, co = decide({"a": R(0, 1), "b": R(0, 1), "c": R(0, 1)}, 30, N, {}, served={"a": N - 30 * 60, "b": N - 50 * 60, "c": N - 40 * 60}, granted=g, **S())
    assert co == ["b"], (st, co)
    # un ammesso per fame non viene fermato dal tetto normale (load alto, suite a mano), finche' non scade il suo turno
    g = {"z"}
    st, co = decide({"z": R(0, 0), "y": R(0, 1)}, 30, N, {"z": N - 5}, served={"z": N - 5, "y": N - 60}, granted=g, extra=2, **S())
    assert st == [] and co == [], (st, co)
    # a turno scaduto cede (altri in attesa) e il posto passa
    g = {"z"}
    st, co = decide({"z": R(0, 0), "y": R(0, 1)}, 5, N, {"z": N - 25}, served={"z": N - 25, "y": N - 60}, granted=g, **S())
    assert st == ["z"], (st, co)
    # preso un job, non e' piu' un'ammissione
    g = {"z"}
    decide({"z": R(1, 0), "y": R(0, 1)}, 5, N, {}, served={}, granted=g, **S())
    assert g == set(), g
    # SVEGLIO ALMENO 10 MINUTI (default): ripreso 73 s fa, nessun job, altri in attesa, posti liberi -> non va in pausa
    N = 100000
    st, co = decide({"z": R(0, 0), "y": R(0, 1), "x": R(0, 1)}, 15, N, {"z": N - 73}, served={"z": N - 73, "y": N - 5000, "x": N - 900},
                    max_jobs=2, load_cap=24)
    assert st == [] and "z" not in st, (st, co)
    # lo stesso a 9 minuti e 59: ancora sveglio; a 10 minuti cede il turno
    st, co = decide({"z": R(0, 0), "y": R(0, 1)}, 15, N, {"z": N - 599}, served={"z": N - 599, "y": N - 5000}, max_jobs=2, load_cap=24)
    assert st == [], st
    st, co = decide({"z": R(0, 0), "y": R(0, 1)}, 15, N, {"z": N - 601}, served={"z": N - 601, "y": N - 5000}, max_jobs=2, load_cap=24)
    assert st == ["z"], st
    # con un job preso non e' piu' fermabile per rotazione (e' un job, non un runner libero)
    st, co = decide({"z": R(1, 0), "y": R(0, 1)}, 15, N, {}, served={}, max_jobs=2, load_cap=24)
    assert "z" not in st, st
    # nessun job: tre posti, tre svegli
    st, co = D({k: R(0, 1) for k in "abcde"}, 1, 100, {})
    assert st == [] and len(co) == 3, (st, co)
    # JOB IN MANO (23/11 03:53:48): il job arriva a un Listener nello stesso istante della pausa
    P = lambda w, s, p=False, h=False: {"worker": w, "stopped": s, "pending": p, "hold": h}
    big = dict(max_jobs=2, load_cap=24)
    # a) congelato mentre il job gli arrivava: ha dati non letti, load alto, 2 job in corso (nessun posto libero) -> ripreso subito
    st, co = decide({"a": P(1, 0), "b": P(1, 0), "z": P(0, 1, p=True)}, 30, 1000, {}, **big)
    assert co == ["z"] and st == [], (st, co)
    # b) lo stesso senza dati non letti resta fermo: la pausa normale non cambia
    st, co = decide({"a": P(1, 0), "b": P(1, 0), "z": P(0, 1)}, 30, 1000, {}, **big)
    assert co == [] and st == [], (st, co)
    # c) Worker vivo con il Listener congelato (il job e' partito e il Listener e' stato fermato dopo): ripreso subito
    st, co = decide({"a": P(1, 0), "z": P(1, 1)}, 30, 1000, {}, **big)
    assert co == ["z"], (st, co)
    # d) sveglio, senza job, tetto che lo vorrebbe fermare, ma ha dati in arrivo -> non si ferma
    st, co = decide({"a": P(1, 0), "b": P(1, 0), "z": P(0, 0, p=True)}, 30, 1000, {"z": 0}, **big)
    assert st == [], (st, co)
    # e) appena ripreso per un dato in arrivo (hold): non si ferma neanche dopo i 600 s di rotazione, e occupa un posto
    st, co = decide({"a": P(1, 0), "z": P(0, 0, h=True), "y": P(0, 1)}, 5, 1000, {"z": 0}, served={"y": 900}, **big)
    assert st == [] and co == [], (st, co)
    # f) un runner con dati in arrivo conta come un job: con 1 job in corso e 1 in arrivo il terzo non parte
    st, co = decide({"a": P(1, 0), "z": P(0, 0, p=True), "y": P(0, 1)}, 5, 1000, {}, served={"y": 900}, **big)
    assert co == [], (st, co)
    # g) dopo il job il Listener torna normale (niente pending/hold): la pausa di rotazione riparte
    st, co = decide({"a": P(1, 0), "z": P(0, 0), "y": P(0, 1)}, 5, 1000, {"z": 0}, served={"y": 900, "z": 990}, max_jobs=2, load_cap=24, rotate_s=600)
    assert st == ["z"], (st, co)
    # STARVATION SURVIVES THE PIN (25/11 11:54:58, run 45605471183): a runner woken "per fame" writes its log at once, so for
    # a few seconds it is pinned (pending), hence not in `awake`. Its grant must not be dropped there: it was, and once the
    # log went quiet it counted as a plain awake runner, the newest, and was paused 10 s after the wake with 0 jobs running.
    # 722 of 1274 starvation wakes on 22-25/11 ended in under 30 s; the e2e shard booked on it waited 21 minutes.
    g = {"z"}
    decide({"a": P(1, 0), "z": P(0, 0, p=True), "y": P(0, 0), "x": P(0, 1)}, 5, 1000, {"z": 994, "y": 900},
           served={"z": 994, "y": 900, "x": 100}, granted=g, max_jobs=2, load_cap=24, rotate_s=600)
    assert "z" in g, g
    st, co = decide({"a": P(1, 0), "z": P(0, 0), "y": P(0, 0), "x": P(0, 1)}, 5, 1002, {"z": 994, "y": 900},
                    served={"z": 994, "y": 900, "x": 100}, granted=g, max_jobs=2, load_cap=24, rotate_s=600)
    assert "z" not in st, (st, co)
    # A REAL MESSAGE ALWAYS WAKES (25/11 11:36:27): the broker's empty long-poll answer is 236-244 bytes (1240 of the
    # wakes logged on 22-25/11); a job or label message is 326 bytes or more. Only the empty answer is held to one probe
    # per pause inside the window; a real one wakes the Listener whenever it arrives, or a job waits in the socket.
    assert wake_on_data(242, 10, 0) and not wake_on_data(242, 10, 1) and not wake_on_data(242, 120, 0)
    assert wake_on_data(568, 10, 1), "a job message after the one probe must wake the Listener"
    assert wake_on_data(328, 600, 3), "a real message outside the probe window must wake the Listener"
    assert not wake_on_data(0, 10, 0)
    assert not wake_on_data(328, 15, 0, load1=40) and not wake_on_data(570, 239, 0, load1=40), "load alto: il dato aspetta"
    assert wake_on_data(570, 241, 0, load1=40) and wake_on_data(328, 15, 0, load1=20), "scaduta l'attesa o load basso: sveglia"
    # YIELD (15/12, 17/12): only worse tiers than the best waiting unit yield, urgent or not; no queue view, nobody
    Ty = {"ci-runner@1": 2, "hetzner-runner@org2": 0, "zenocms-runner@1": 0, "quadra-runner@1": 1}.get
    assert yielding({"ci-runner@1", "zenocms-runner@1", "quadra-runner@1"}, ["hetzner-runner@org2"], set(), Ty) == {"ci-runner@1", "quadra-runner@1"}
    assert yielding({"ci-runner@1"}, ["hetzner-runner@org2"], {"ci-runner@1"}, Ty) == {"ci-runner@1"}, "an urgent unit of a worse tier yields to a client"
    assert yielding({"zenocms-runner@1", "hetzner-runner@org2"}, ["ci-runner@1"], {"ci-runner@1"}, Ty) == set(), "a client never yields to an urgent topics-app unit"
    assert yielding({"ci-runner@1"}, ["quadra-runner@1"], set(), Ty) == {"ci-runner@1"}
    assert yielding({"ci-runner@1"}, None, set(), Ty) == set() and yielding({"ci-runner@1"}, [], set(), Ty) == set()
    # QUEUE (07/12 20:04, card 78ffd8b4): 0 jobs, load 1.6, cap 5, five runners awake for nothing after blind wakes, the org
    # runner paused with jobs of zenocms-sdk and two client sites queued for it. It stayed paused 15 minutes; now it is
    # woken in the same tick, and the runner awake longest gives its place up, so awake + running stay within the cap.
    Q = dict(max_jobs=5, load_cap=16, rotate_s=600)
    rs = {u: P(0, 0) for u in "abcde"}
    rs.update({"org": P(0, 1), "q1": P(0, 1), "q2": P(0, 1)})
    la = {"a": N - 500, "b": N - 400, "c": N - 300, "d": N - 200, "e": N - 100}
    st, co = decide(rs, 1.6, N, la, served={"org": N - 60, "q1": N - 900, "q2": N - 800}, wanted=["org"], covered=set(), **Q)
    assert co == ["org"] and st == ["a"], (st, co)
    # without the queue (no token, or a stale view) nothing changes: the org runner waits for its turn
    st, co = decide(rs, 1.6, N, la, served={"org": N - 60, "q1": N - 900, "q2": N - 800}, **Q)
    assert co == [] and st == [], (st, co)
    # a free place goes to the runner with a queued job before the one paused longest
    rs2 = {"a": P(1, 0), "org": P(0, 1), "q1": P(0, 1)}
    st, co = decide(rs2, 2, N, {}, served={"org": N - 10, "q1": N - 5000}, wanted=["org"], covered=set(), max_jobs=2, load_cap=16)
    assert co == ["org"] and st == [], (st, co)
    # THE CAP HOLDS: 5 jobs running, a job queued for the paused org runner: it waits, nobody else is touched
    rs3 = {u: P(1, 0) for u in "abcde"}; rs3["org"] = P(0, 1)
    st, co = decide(rs3, 3, N, {}, served={}, wanted=["org"], covered=set(), **Q)
    assert co == [] and st == [], (st, co)
    # and over the load cap a queued job does not open a new place either (4 running, load 30)
    rs4 = {u: P(1, 0) for u in "abcd"}; rs4["org"] = P(0, 1)
    st, co = decide(rs4, 30, N, {}, served={}, wanted=["org"], covered=set(), **Q)
    assert co == [] and st == [], (st, co)
    # two queued jobs, one place: one runner is woken, not two
    rs5 = {u: P(1, 0) for u in "abcd"}; rs5.update({"org": P(0, 1), "q1": P(0, 1)})
    st, co = decide(rs5, 3, N, {}, served={}, wanted=["q1", "org"], covered=set(), **Q)
    assert co == ["q1"] and st == [], (st, co)
    # an awake runner a queued job is waiting for is not paused by the rotation, even after its 10 minutes
    st, co = decide({"z": P(0, 0), "y": P(0, 1)}, 5, N, {"z": N - 700}, served={"y": N - 5000}, covered={"z"}, wanted=[], max_jobs=2, load_cap=24)
    assert "z" not in st, (st, co)
    # nor given up for another queued job: only runners nobody waits for give their place up
    rs6 = {"a": P(1, 0), "z": P(0, 0), "org": P(0, 1)}
    st, co = decide(rs6, 2, N, {"z": N - 50}, served={}, wanted=["org"], covered={"z"}, max_jobs=2, load_cap=24)
    assert st == [] and co == [], (st, co)
    # one admitted for starvation gives its place up too: it was woken blind
    g = {"s"}
    st, co = decide({"a": P(1, 0), "s": P(0, 0), "org": P(0, 1)}, 30, N, {"s": N - 30}, served={"s": N - 30}, granted=g,
                    wanted=["org"], covered=set(), max_jobs=2, load_cap=24)
    assert st == ["s"] and co == ["org"] and "s" not in g, (st, co, g)
    # match_queue: labels must all be on the runner; an org runner takes only private repos; awake runners first;
    # one runner per job; a job started after the view consumes its job
    fz = frozenset
    ident = {"org": ("org", fz({"self-hosted", "linux", "x64", "hetzner"})), "bk": ("armonia/quadra-backup", fz({"self-hosted", "linux", "x64", "hetzner"})),
             "q1": ("armonia/quadra", fz({"fisso-quadra"})), "q2": ("armonia/quadra", fz({"fisso-quadra"}))}
    live = {"org": P(0, 1), "bk": P(0, 0), "q1": P(0, 1), "q2": P(0, 1)}
    H = fz({"self-hosted", "hetzner"})
    wq, cq = match_queue([("armonia/zenocms-sdk", H, True)], live, ident)
    assert wq == ["org"] and cq == set(), (wq, cq)
    assert match_queue([("armonia/public-site", H, False)], live, ident) == ([], set()), "public repo: the org runner group refuses it"
    assert match_queue([("armonia/zenocms-sdk", fz({"ubuntu-latest"}), True)], live, ident) == ([], set()), "GitHub-hosted job: nobody here"
    wq, cq = match_queue([("armonia/quadra-backup", H, True)], live, ident)
    assert wq == [] and cq == {"bk"}, ("the awake backup runner takes it: nobody to wake", wq, cq)
    wq, cq = match_queue([("armonia/quadra", fz({"fisso-quadra"}), True)] * 3, live, ident)
    assert wq == ["q1", "q2"], wq
    live["q1"] = P(1, 0)
    wq, cq = match_queue([("armonia/quadra", fz({"fisso-quadra"}), True)], live, ident, absorbed=["q1"])
    assert wq == [], ("the job q1 just started is the queued one: q2 stays paused", wq)
    # 12/12 18:43: the light runners l1, l2 busy, governed runners 1..4 paused, light jobs queued. A paused runner wakes only
    # for a job whose labels it carries, so the four woke for nothing until they carried permanent-light too.
    LR = "armonia/topics-app"
    labs_old = fz({"permanent", "permanent-release", "permanent-overflow"})
    labs_new = labs_old | {"permanent-light"}      # runners 1 and 2 only: 3 and 4 stay free for the pn-* bookings
    live = {"l1": P(1, 0), "l2": P(1, 0), **{f"n{i}": P(0, 1) for i in range(1, 5)}}
    light_job = [(LR, fz({"permanent-light"}), False)]
    ident = {"l1": (LR, fz({"permanent-light"})), "l2": (LR, fz({"permanent-light"})), **{f"n{i}": (LR, labs_old) for i in range(1, 5)}}
    assert match_queue(light_job * 7, live, ident) == ([], set()), "without the light label nobody wakes for a light job"
    ident = {**ident, **{f"n{i}": (LR, labs_new) for i in (1, 2)}}
    wq, cq = match_queue(light_job * 7, live, ident)
    assert wq == ["n1", "n2"], ("only the paused runners that carry the light label wake; n3 and n4 stay paused, bookable", wq)
    wq, cq = match_queue([(LR, fz({"pn-9-1"}), False)], live, {**ident, "n1": (LR, labs_new | {"pn-9-1"})})
    assert wq == ["n1"], ("a booking label still picks the booked runner only", wq)
    # QueueWatch with a fake GitHub: pagination, 304 from the cache, queued jobs in queued and in_progress runs
    calls = []
    pages = {
        "/orgs/armonia/repos?type=all&per_page=100": (200, "e1", [{"full_name": "armonia/zenocms-sdk", "private": True, "pushed_at": "2026-12-07T20:02:09Z"}], "/orgs/armonia/repos?page=2"),
        "/orgs/armonia/repos?page=2": (200, "e2", [{"full_name": "armonia/old", "private": True, "pushed_at": "2020-01-01T00:00:00Z"},
                                                   {"full_name": "armonia/gone", "private": True, "archived": True}], None),
        "/orgs/armonia/actions/runners?per_page=100": (200, "e3", {"runners": [{"name": "topics-permanent-node-org", "labels": [{"name": "self-hosted"}, {"name": "Hetzner"}]},
                                                                               {"name": "topics-permanent-node-acme-1", "labels": [{"name": "fisso-acme"}]}]}, None),
        "/repos/armonia/zenocms-sdk/actions/runs?status=queued&per_page=100": (200, "e4", {"workflow_runs": [{"id": 7}]}, None),
        "/repos/armonia/zenocms-sdk/actions/runs?status=in_progress&per_page=100": (200, "e5", {"workflow_runs": []}, None),
        "/repos/armonia/zenocms-sdk/actions/runs/7/jobs?filter=latest&per_page=100": (200, "e6", {"jobs": [
            {"status": "queued", "id": 41, "labels": ["self-hosted", "hetzner"], "created_at": "2026-12-07T20:30:00Z"},
            {"status": "completed", "labels": ["self-hosted", "hetzner"], "created_at": "2026-12-07T20:29:00Z"}]}, None),
        "/repos/armonia/old/actions/runs?status=queued&per_page=100": (200, "e7", {"workflow_runs": []}, None),
        "/repos/armonia/old/actions/runs?status=in_progress&per_page=100": (200, "e8", {"workflow_runs": []}, None),
    }

    def fake(path, etag):
        calls.append((path, etag))
        st_, et, body, nxt = pages[path]
        return (304, et, None, None) if etag == et else (st_, et, body, nxt)
    clock = [calendar.timegm((2026, 12, 7, 20, 31, 0, 0, 0, 0))]
    w = QueueWatch("t", fetch=fake, clock=lambda: clock[0])
    w.round()
    snap, labels = w.view()
    assert snap[1] == [("armonia/zenocms-sdk", fz({"self-hosted", "hetzner"}), True, 41)], snap
    assert labels == {"topics-permanent-node-org": fz({"self-hosted", "hetzner"}), "topics-permanent-node-acme-1": fz({"fisso-acme"})}, labels
    assert "armonia/gone" not in w.repos, "archived repos are not polled"
    assert w.repos["armonia/zenocms-sdk"]["next"] == clock[0] + QUEUE_HOT_S and w.repos["armonia/old"]["next"] == clock[0] + QUEUE_COLD_S
    calls.clear(); clock[0] += QUEUE_HOT_S
    w.round()
    # the jobs of run 7, read a round ago, are not asked again before QUEUE_RUNNING_S
    assert sorted(c[0] for c in calls) == sorted(["/repos/armonia/zenocms-sdk/actions/runs?status=queued&per_page=100",
                                     "/repos/armonia/zenocms-sdk/actions/runs?status=in_progress&per_page=100"]), calls
    assert all(c[1] for c in calls), "second round: every request is conditional"
    assert w.view()[0][1] == snap[1], "a 304 keeps the jobs it had"
    # 10/12: the ETag cache survives a restart, so the first round after it is conditional too (a cold one cost 328)
    import tempfile
    cf = tempfile.mkdtemp() + "/c.json"
    w.cache_file = cf; w.save_cache()
    w2 = QueueWatch("t", fetch=fake, clock=lambda: clock[0], cache_file=cf)
    assert w2.cache.keys() == w.cache.keys() and all(v[0] for v in w2.cache.values()), "etags reloaded"
    # jobs of a run in progress are re-read at most every QUEUE_RUNNING_S
    rp = "/repos/armonia/zenocms-sdk/actions/runs/9/jobs?filter=latest&per_page=100"
    ip = "/repos/armonia/zenocms-sdk/actions/runs?status=in_progress&per_page=100"
    w2.cache[ip] = (w2.cache[ip][0], {"workflow_runs": [{"id": 9}]}, None)
    w2.cache[rp] = ("e", {"jobs": []}, None); w2.jobs_at[rp] = clock[0]
    calls.clear(); w2.poll_repo("armonia/zenocms-sdk", {"private": True})
    assert rp not in [c[0] for c in calls], calls
    w2.jobs_at[rp] = clock[0] - QUEUE_RUNNING_S
    calls.clear(); pages.setdefault(rp, (304, None, None, None))
    w2.poll_repo("armonia/zenocms-sdk", {"private": True})
    assert rp in [c[0] for c in calls], calls
    # a run whose updated_at changed (a needs: job just queued) has its jobs re-read at once, not after QUEUE_RUNNING_S
    w2.jobs_at[rp] = clock[0]
    calls.clear(); w2.poll_repo("armonia/zenocms-sdk", {"private": True})
    assert rp not in [c[0] for c in calls], "same updated_at: jobs not asked again"
    w2.cache[ip] = (w2.cache[ip][0], {"workflow_runs": [{"id": 9, "updated_at": "2026-12-07T20:32:00Z"}]}, None)
    calls.clear(); w2.poll_repo("armonia/zenocms-sdk", {"private": True})
    assert rp in [c[0] for c in calls], "new updated_at: jobs re-read at once"
    # a round where GitHub fails is not a view: the snapshot keeps its old time, and goes stale
    pages["/repos/armonia/zenocms-sdk/actions/runs?status=queued&per_page=100"] = (500, None, None, None)
    t_ok = w.view()[0][0]; clock[0] += QUEUE_HOT_S; w.cache.clear()
    try:
        w.round(); raise AssertionError("a failed round must raise")
    except RuntimeError:
        pass
    assert w.view()[0][0] == t_ok
    # labels are exact: a runner listed with only `fisso-acme` does not take a [self-hosted, fisso-acme] job (07/12: one
    # such job sat queued 3 h with the runner idle), so it is not woken for it
    acme = {"m": ("armonia/acme", fz({"fisso-acme"}))}
    assert match_queue([("armonia/acme", fz({"self-hosted", "fisso-acme"}), True, 5)], {"m": P(0, 1)}, acme) == ([], set())
    # BOOKING LABEL (11/12): a job queued for pn-<run>-<n>, a label added after the last read of the runners, re-reads
    # them within QUEUE_LABELS_S, not QUEUE_META_S: the booked runner is then matched and woken
    pages.clear(); calls.clear()
    rl = "/orgs/armonia/actions/runners?per_page=100"
    pages.update({
        "/orgs/armonia/repos?type=all&per_page=100": (200, "b1", [{"full_name": "armonia/topics-app", "private": False, "pushed_at": "2026-12-11T04:00:00Z"}], None),
        rl: (200, "b2", {"runners": [{"name": "topics-permanent-node-1", "labels": [{"name": "permanent"}]}]}, None),
        "/repos/armonia/topics-app/actions/runs?status=queued&per_page=100": (200, "b3", {"workflow_runs": []}, None),
        "/repos/armonia/topics-app/actions/runs?status=in_progress&per_page=100": (200, "b4", {"workflow_runs": [{"id": 5, "updated_at": "a"}]}, None),
        "/repos/armonia/topics-app/actions/runs/5/jobs?filter=latest&per_page=100": (200, "b5", {"jobs": [
            {"status": "queued", "id": 8, "labels": ["pn-5-1"], "created_at": "2026-12-11T04:01:00Z"}]}, None)})
    t = [calendar.timegm((2026, 12, 11, 4, 2, 0, 0, 0, 0))]
    wb = QueueWatch("t", fetch=fake, clock=lambda: t[0])
    wb.round()
    assert wb.labels_at == t[0] and wb.unknown_booking(), "first round: labels read, pn-5-1 not among them"
    pages[rl] = (200, "b6", {"runners": [{"name": "topics-permanent-node-1", "labels": [{"name": "permanent"}, {"name": "pn-5-1"}]}]}, None)
    t[0] += QUEUE_LABELS_S
    wb.round()
    assert wb.view()[1]["topics-permanent-node-1"] == fz({"permanent", "pn-5-1"}), "booking label read within QUEUE_LABELS_S"
    assert not wb.unknown_booking()
    calls.clear(); t[0] += QUEUE_LABELS_S
    wb.round()
    assert rl not in [c[0] for c in calls], "every label known: the runners are not read again before QUEUE_META_S"
    # GIVE UP: an awake runner that GitHub does not give the job it seemed to fit: after giveup_s the job is ignored, so the
    # runner is neither covered nor woken again for it (07/12 21:09: wake and pause every 4 s)
    class FakeWatch:
        def view(self):
            return (1000, [("armonia/q", fz({"fisso-q"}), True, 77)]), {}
    qi = {"q1": ("armonia/q", fz({"fisso-q"}))}
    seen, ign = {}, {}
    w1 = queue_wants(FakeWatch(), {"q1": {"listener": 1, "worker": False, "stopped": False}}, {"q1": 1}, 1010, {}, seen, ign, giveup_s=120, ident=qi)
    assert w1 == ([], {"q1"}, 1) and seen == {77: 1010}, (w1, seen)
    w2 = queue_wants(FakeWatch(), {"q1": {"listener": 1, "worker": False, "stopped": False}}, {"q1": 1}, 1131, {}, seen, ign, giveup_s=120, stale_s=999, ident=qi)
    assert 77 in ign, ign
    w3 = queue_wants(FakeWatch(), {"q1": {"listener": 1, "worker": False, "stopped": True}}, {"q1": 1}, 1140, {}, seen, ign, stale_s=999, ident=qi)
    assert w3 == ([], set(), 0), ("ignored: nobody woken for it", w3)
    # an old view is not trusted: the blind rules decide
    assert queue_wants(FakeWatch(), {}, {}, 1000 + QUEUE_STALE_S + 1, {}, ident=qi) == (None, None, None)
    # with a fresh view starvation is not guessed: a runner nobody's job waits for is not woken "per fame"
    g = set()
    st, co = decide({"a": P(1, 0), "z": P(0, 1)}, 30, N, {}, served={"z": N - 40 * 60}, granted=g, wanted=[], covered=set(),
                    max_jobs=2, load_cap=24, starve_s=1200)
    assert co == [] and not g, (st, co, g)
    # lettura dei segnali su Linux: socket con byte non letti e log del Listener appena scritto
    if os.path.exists("/proc/net/tcp"):
        import socket, tempfile
        srv = socket.socket(); srv.bind(("127.0.0.1", 0)); srv.listen(1)
        cli = socket.create_connection(srv.getsockname()); conn, _ = srv.accept()
        assert not pending_data(os.getpid()), "nessun dato ancora"
        conn.sendall(b"x" * 242); time.sleep(0.2)
        assert pending_data(os.getpid()), "242 byte non letti: pending_data deve dire True"
        cli.recv(242); time.sleep(0.2)
        assert not pending_data(os.getpid()), "letti: torna False"
        for x in (cli, conn, srv):
            x.close()
        # freeze(): il dato arriva tra il controllo e il congelamento -> il Listener torna in marcia (senza il controllo dopo, resta fermo)
        d2 = tempfile.mkdtemp(); os.makedirs(d2 + "/_diag"); lg = d2 + "/_diag/Runner_x.log"
        open(lg, "w").write("x"); os.utime(lg, (time.time() - 60,) * 2)
        state = lambda p: open(f"/proc/{p}/stat").read().rsplit(")", 1)[1].split()[0]

        def wait_state(pid, target, timeout=2.0):
            # SIGSTOP/SIGCONT are delivered when the scheduler gets to it, not synchronously:
            # a fixed sleep flakes on a loaded runner (25/11, gates-2 red on an unrelated PR).
            deadline = time.time() + timeout
            s = state(pid)
            while s != target and time.time() < deadline:
                time.sleep(0.05)
                s = state(pid)
            return s

        a = subprocess.Popen(["sleep", "60"], cwd=d2); b = subprocess.Popen(["sleep", "60"], cwd=d2)
        try:
            time.sleep(0.2)
            assert freeze(a.pid) is True and state(a.pid) == "T", "quiet log: frozen, and already T when freeze() returns"
            os.kill(a.pid, signal.SIGCONT)
            assert freeze(b.pid, between=lambda: os.utime(lg, None)) is False, "ha scritto nel log mentre lo si fermava"
            time.sleep(0.3)
            assert state(b.pid) != "T", "Listener rimasto congelato con un job appena arrivato"
        finally:
            for p in (a, b):
                p.kill(); p.wait()
            import shutil; shutil.rmtree(d2, ignore_errors=True)
        z = subprocess.Popen(["true"])
        try:
            assert wait_state(z.pid, "Z") == "Z", "the child must be a zombie for this case"
            t0 = time.time()
            assert freeze(z.pid, wait=5) is False, "never stopped: freeze() must say so, not True"
            assert time.time() - t0 < 2, "the wait for T is bounded"
        finally:
            z.wait()
        old = os.getcwd(); d = tempfile.mkdtemp()
        try:
            os.makedirs(d + "/_diag"); open(d + "/_diag/Runner_x.log", "w").write("x"); os.chdir(d)
            assert recent_log(os.getpid(), 8), "log scritto adesso"
            os.utime(d + "/_diag/Runner_x.log", (time.time() - 60,) * 2)
            assert not recent_log(os.getpid(), 8), "log fermo da 60 s"
            open(d + "/_diag/Runner_x.log", "w").write("Worker finished for job a\nAcknowledging runner request 'b'\n")
            assert taking_job(os.getpid()), "a job acknowledged after the last one finished: held"
            open(d + "/_diag/Runner_x.log", "a").write("Worker finished for job b\n")
            assert not taking_job(os.getpid()), "between two jobs: free to give its place up"
            open(d + "/_diag/Runner_x.log", "a").write("Acknowledging runner request 'c'\n")
            os.utime(d + "/_diag/Runner_x.log", (time.time() - 60,) * 2)
            assert not taking_job(os.getpid(), 8), "a stale acknowledgement does not hold: never longer than recent_log"
            assert acquiring(os.getpid()), "acknowledged 60 s ago, log silent (acquirejob retrying): still held"
            os.utime(d + "/_diag/Runner_x.log", (time.time() - ACQUIRE_S - 5,) * 2)
            assert not acquiring(os.getpid()), "past ACQUIRE_S a silent acknowledgement no longer pins the runner"
            open(d + "/_diag/Runner_x.log", "a").write("Skipping message Job. Job message already acquired 'c'\n")
            assert not acquiring(os.getpid()), "an acquisition GitHub refused ends the hold"
            open(d + "/_diag/Runner_x.log", "a").write("Acknowledging runner request 'd'\nWorker finished for job c. Code: 100\n")
            assert acquiring(os.getpid()), "the end of the previous job does not free a runner that holds the next one"
            open(d + "/_diag/Runner_x.log", "a").write("Worker finished for job d. Code: 100\n")
            assert not acquiring(os.getpid()), "its own end does"
        finally:
            os.chdir(old); import shutil; shutil.rmtree(d, ignore_errors=True)
    t = {"ci-runner": 75, "ci-probe-runner": 1}
    assert job_limit_s("ci-runner@l1.service", t, 370) == 4500
    assert job_limit_s("ci-probe-runner@stuck.service", t, 370) == 60
    assert job_limit_s("quadra-runner@2.service", t, 370) == 370 * 60, "unlisted repos keep GitHub's 360 plus margin"
    # TIER (10/12): 5 places, 4 topics-app jobs running, one topics-app runner idle and covered by its own queue,
    # zenocms wanted: the topics-app runner gives its place up, zenocms goes in. Without tiers it kept it (the bug).
    T = {"t1": 2, "t2": 2, "t3": 2, "t4": 2, "t5": 2, "zen": 0, "q": 1}.get
    rs = {"t1": P(1, 0), "t2": P(1, 0), "t3": P(1, 0), "t4": P(1, 0), "t5": P(0, 0), "zen": P(0, 1), "q": P(0, 1)}
    st, co = decide(rs, 8, N, {"t5": N - 30}, served={}, wanted=["q", "zen"], covered={"t5"}, max_jobs=5, load_cap=16)
    assert st == [] and co == [], (st, co)
    st, co = decide(rs, 8, N, {"t5": N - 30}, served={}, wanted=["q", "zen"], covered={"t5"}, max_jobs=5, load_cap=16, tier=T)
    assert st == ["t5"] and co == ["zen"], (st, co)   # place handed over in the same tick, cap still 5
    rs["t5"] = P(0, 1)
    st, co = decide(rs, 8, N, {}, served={}, wanted=["t5", "q", "zen"], covered=set(), max_jobs=5, load_cap=16, tier=T)
    assert st == [] and co == ["zen"], (st, co)        # client before Armonia before topics-app, cap still 5
    # a covered runner of a better tier never gives up its place to a worse wanted one
    st, co = decide({"a": P(1, 0), "zen": P(0, 0), "t5": P(0, 1)}, 5, N, {"zen": N - 30}, served={}, wanted=["t5"],
                    covered={"zen"}, max_jobs=2, load_cap=16, tier={"zen": 0, "t5": 2}.get)
    assert st == [] and co == [], (st, co)
    # RELEASE (10/12 15:45, PR #2819): cap 5 full of other repos' awake runners, a zenocms runner starving, the release
    # runner paused with a release job queued: the release takes the next place, before rotation, starvation and tiers.
    rs = {"z1": P(1, 0), "z2": P(1, 0), "q1": P(1, 0), "q2": P(1, 0), "zi": P(0, 0), "rel": P(0, 1), "zs": P(0, 1)}
    Tr = {"rel": 2, "zs": 0, "zi": 0}.get
    st, co = decide(rs, 8, N, {"zi": N - 30}, served={"zs": N - 5000}, wanted=["zs", "rel"], covered={"zi"},
                    max_jobs=5, load_cap=16, tier=lambda u: Tr(u, 1))
    assert "rel" not in co, (st, co)                   # without the priority the release waits behind the client tier
    st, co = decide(rs, 8, N, {"zi": N - 30}, served={"zs": N - 5000}, wanted=["zs", "rel"], covered={"zi"},
                    max_jobs=5, load_cap=16, tier=lambda u: Tr(u, 1), urgent={"rel"})
    assert st == [] and co == [], (st, co)             # 17/12: zi (tier 0, covered) never gives up for a tier-2 release
    # the release still goes first within its own tier: same cap, a tier-2 PR runner and the release wanted, one place
    rs2 = {"z1": P(1, 0), "z2": P(1, 0), "q1": P(1, 0), "q2": P(1, 0), "pr": P(0, 1), "rel": P(0, 1)}
    st, co = decide(rs2, 8, N, {}, served={}, wanted=["pr", "rel"], covered=set(), max_jobs=5, load_cap=16,
                    tier=lambda u: 2, urgent={"rel"})
    assert co == ["rel"], (st, co)
    # the load cap does not hold a release (11/12): over it the release still gets a place under max_jobs
    st, co = decide(rs, 30, N, {"zi": N - 30}, served={}, wanted=["rel"], covered=set(), max_jobs=5, load_cap=16, urgent={"rel"})
    assert co == ["rel"], (st, co)
    # MERGE QUEUE (11/12 23:17-23:52Z, run 48896558510): load1 48 > cap 16 from offload scripts, 2/5 jobs running, a pn-
    # booked job queued 30 min for paused ci-runner@1: woken at once. A non-urgent wanted runner still waits for the load.
    assert is_urgent_job(frozenset({"self-hosted", "pn-48896558510-1"})) and not is_urgent_job(frozenset({"permanent"}))
    # MERGE LANE (18/12/2026): a merge group's light job queued on the merge label is urgent too. Merge runner paused, load 30
    # over a cap of 24, 3 jobs running, one such job queued: it is woken. Without MERGE_LABEL in is_urgent_job it stayed paused (nothing woken).
    assert is_urgent_job(frozenset({"self-hosted", "permanent-merge"})) and not is_urgent_job(frozenset({"permanent-light"}))
    rm = {"ci-runner@m1": {"worker": False, "stopped": True, "pending": False, "hold": False},
          **{"ci-runner@%d" % k: {"worker": True, "stopped": False, "pending": False, "hold": False} for k in (1, 2, 3)}}
    st, co = decide(rm, 30, N, {}, served={}, wanted=["ci-runner@m1"], covered=set(), max_jobs=5, load_cap=24, urgent={"ci-runner@m1"})
    assert co == ["ci-runner@m1"], "a paused merge runner with a queued merge job wakes over the load cap: %r" % (st,)
    st, co = decide(rm, 30, N, {}, served={}, wanted=["ci-runner@m1"], covered=set(), max_jobs=5, load_cap=24, urgent=set())
    assert co == [], "the same case without the urgency stays paused: the failure the merge label in is_urgent_job fixes"
    # MERGE LANE, real state (19/12/2026): 4 idle merge runners, 6 governed jobs running (cap 6), load 30 over the cap of 24.
    # The lane opens only on runners online AND idle (light-lane.sh), and a paused Listener reads as offline, so the merge
    # runners must be outside the governor: not in governed_units(), hence never in the units decide() may stop.
    # With the exemption removed the same state pauses every one of them (the failure: the lane never opened).
    L = lambda u: {"listener": True, "worker": False}
    ru = {"ci-runner@m%d" % k: L(0) for k in (1, 2, 3, 4)}
    ru.update({"ci-runner@%d" % k: L(0) for k in (0, 1, 2, 3, 4, 5, 6)})
    assert is_exempt("ci-runner@m1.service") and is_exempt("ci-runner@m4.service") and is_exempt("ci-runner@0.service")
    assert not is_exempt("ci-runner@l1.service") and not is_exempt("ci-runner@1.service")
    ru_u = {k + ".service": v for k, v in ru.items()}
    gov = governed_units(ru_u)
    assert not any("@m" in u for u in gov) and "ci-runner@1.service" in gov, sorted(gov)
    gov_bad = governed_units(ru_u, exempt=_exempt_set("ci-runner:0"))
    assert sum("@m" in u for u in gov_bad) == 4, "without the exemption the merge runners are governed"
    def idle_stop(g):
        g = {u[:-8]: {"worker": u[:-8] in busy, "stopped": False, "pending": False, "hold": False} for u in g}
        return decide(g, 30, N, {}, served={}, wanted=[], covered=set(), max_jobs=6, load_cap=24, urgent=set())[0]
    busy = {"ci-runner@%d" % k for k in range(1, 7)}
    assert not any("@m" in u for u in idle_stop(gov)), "merge runners are never stopped over the load cap"
    assert sum("@m" in u for u in idle_stop(gov_bad)) == 4, "the same state without the exemption pauses all 4 merge runners: the lane stays closed"
    # MERGE LANE NEVER PAUSED (20/12/2026, load 110 on 16 cores): permanent-merge-1/2/3 were paused and the merge groups died.
    # Identity comes from the runner's GitHub name / label, not from the unit name, so it holds even with CI_EXEMPT overridden.
    assert is_merge_runner("topics-permanent-node-merge-3") and is_merge_runner("b-light-1", frozenset({"permanent-merge"}))
    assert not is_merge_runner("topics-permanent-node-light-1", frozenset({"permanent-light"})) and not is_merge_runner("quadra1")
    import tempfile
    tmp = tempfile.mkdtemp()
    procs = {}
    try:
        for unit, agent in {"ci-runner@7.service": "topics-permanent-node-merge-1", "ci-runner@8.service": "b-light-1",
                            "ci-runner@9.service": "topics-permanent-node-light-1", "quadra-runner@1.service": "quadra1",
                            "quadra-runner@2.service": "quadra2", "zenocms-runner@1.service": "zenocms1",
                            "ci-runner@1.service": "topics-permanent-node-1", "ci-runner@2.service": "topics-permanent-node-2"}.items():
            d = os.path.join(tmp, unit)
            os.mkdir(d)
            json.dump({"agentName": agent, "gitHubUrl": "https://github.com/armonia/x"}, open(os.path.join(d, ".runner"), "w"))
            procs[unit] = subprocess.Popen(["sleep", "30"], cwd=d)
        lb = {"b-light-1": frozenset({"self-hosted", "permanent-merge"})}
        rr = {u: {"listener": p.pid, "worker": False, "stopped": False} for u, p in procs.items()}
        mu = merge_runner_units(rr, lb)
        assert mu == {"ci-runner@7.service", "ci-runner@8.service"}, mu
        assert merge_runner_units(rr) == {"ci-runner@7.service"}, "no token (no labels): the name rule alone still holds"
        # Same state with CI_EXEMPT overridden (no m* in it): the units that wear the merge label stay out of the governor.
        ov = _exempt_set("ci-runner:0")
        gv, mu2 = lane_split(rr, lb, exempt=ov)            # the very function main() and --status use
        assert mu2 == mu and not (set(gv) & mu), sorted(gv)
        shed = {"quadra-runner@1.service", "quadra-runner@2.service", "zenocms-runner@1.service"}
        pr = {"ci-runner@1.service", "ci-runner@2.service", "ci-runner@9.service"}
        assert set(gv) == shed | pr, sorted(gv)
        # Load 110 over the cap of 16, every runner idle and awake, one place free by design. The merge runners woke last (the ones
        # decide() pauses first when it may touch them) and quadra/zenocms have been awake the longest (the ones the old order kept).
        Pg = lambda: {"worker": False, "stopped": False, "pending": False, "hold": False}
        la = {u: N - 1000 for u in shed}
        la.update({u: N - 100 for u in pr}); la.update({u: N - 1 for u in mu})
        def under_load(group, state=Pg):
            return decide({u: state() for u in group}, 110, N, dict(la), served={}, wanted=[], covered=set(), max_jobs=5, load_cap=16, urgent=set())
        st, co = under_load(gv)
        assert shed <= set(st), st                          # quadra and zenocms are paused first...
        assert len(set(st) & pr) == len(pr) - 1, st         # ...and only then the PR runners: one of them keeps the free place
        assert not (set(st) & mu), "merge runners are never paused under load"
        # Sensitivity: the same load with the merge runners handed to decide() (the exclusion removed) pauses them.
        assert set(under_load(governed_units(rr, exempt=ov))[0]) & mu == mu, "the test must go red without the exclusion"
        # Without the shed-first order the longest-awake quadra/zenocms would keep their places and a PR runner would be paused.
        assert not shed <= set(decide({u: Pg() for u in gv}, 110, N, dict(la), served={}, wanted=[], covered=set(), max_jobs=5,
                                      load_cap=16, urgent=set(), shed_first=set())[0]), "the test must go red without the shed-first order"
        # Left paused by an earlier life (stopped, no worker) the lane is not in what decide() may touch either: main() resumes it.
        assert not (set(decide({u: {**Pg(), "stopped": True} for u in gv}, 110, N, {}, served={}, wanted=[], covered=set(),
                                max_jobs=5, load_cap=16, urgent=set())[1]) & mu)
    finally:
        for p in procs.values():
            p.kill(); p.wait()
        import shutil; shutil.rmtree(tmp, ignore_errors=True)
    rs = {"m1": P(1, 0), "h": P(1, 0), "c1": P(0, 1), "c2": P(0, 1), "z": P(0, 1)}
    T = {"m1": 1, "h": 0, "c1": 2, "c2": 2, "z": 0}.get
    st, co = decide(rs, 48, N, {}, served={"c1": N - 30 * 60, "z": N - 30 * 60}, wanted=["z", "c1"], covered=set(),
                    max_jobs=5, load_cap=16, tier=T)
    assert co == [], (st, co)                          # before: nobody, for 35 minutes
    st, co = decide(rs, 48, N, {}, served={"c1": N - 30 * 60, "z": N - 30 * 60}, wanted=["z", "c1"], covered=set(),
                    max_jobs=5, load_cap=16, tier=T, urgent={"c1"})
    assert co == ["c1"], (st, co)
    # VERIFIER 11/12 (PR #3195): over the load cap the four booked shards of one run wake ONE at a time per repo
    q4 = {"m1": P(1, 0), "h": P(1, 0), "ci@1": P(0, 1), "ci@2": P(0, 1), "ci@3": P(0, 1), "ci@4": P(0, 1)}
    U4 = {"ci@1", "ci@2", "ci@3", "ci@4"}
    g, h = set(), {}
    st, co = decide(q4, 85, N, {}, served={}, wanted=sorted(U4), covered=set(), granted=g, held=h, max_jobs=5, load_cap=16, urgent=U4)
    assert co == ["ci@1"], (st, co)
    q4["ci@1"] = P(0, 0)                               # woken, job not taken yet: the next one still waits
    st, co = decide(q4, 85, N, {"ci@1": N}, served={}, wanted=["ci@2", "ci@3", "ci@4"], covered=set(), granted=g, held=h,
                    max_jobs=5, load_cap=16, urgent=U4 - {"ci@1"})
    assert co == [] and "ci@1" not in st, (st, co)   # nor paused for its sibling
    q4["ci@1"] = P(1, 0)                               # running its shard: still one at a time
    st, co = decide(q4, 85, N, {}, served={}, wanted=["ci@2", "ci@3", "ci@4"], covered=set(), granted=g, held=h,
                    max_jobs=5, load_cap=16, urgent=U4 - {"ci@1"})
    assert co == [], (st, co)
    # pinned and stuck places count against max_jobs: 3 running + 1 pinned + 1 stuck idle = 5, no urgent admission
    rp = {"a": P(1, 0), "b": P(1, 0), "c": P(1, 0), "pin": P(0, 0), "stk": P(0, 1), "u": P(0, 1)}
    rp["pin"]["pending"] = True
    rp["stk"]["pending"] = True
    st, co = decide(rp, 48, N, {"pin": N}, served={}, wanted=["u"], covered=set(), max_jobs=5, load_cap=16, urgent={"u"})
    assert "u" not in co and len([x for x in rp if rp[x]["worker"]]) + len(co) + 1 <= 5, (st, co)
    # max_jobs still holds: 5/5 running, the urgent one waits
    rs5 = dict(rs, a=P(1, 0), b=P(1, 0), d=P(1, 0))
    st, co = decide(rs5, 48, N, {}, served={}, wanted=["c1"], covered=set(), max_jobs=5, load_cap=16, tier=T, urgent={"c1"})
    assert co == [], (st, co)
    # VERIFIER B 12/12 (1): at load 85 a place freed by another repo's runner must not wake a second topics-app shard while
    # the first admitted one has not started yet
    P2 = lambda w, st: {"worker": w, "stopped": st}
    g, h = set(), {}
    U = {"ci-runner@1", "ci-runner@2", "ci-runner@3", "ci-runner@4", "web-runner@1"}
    rs = {"x@1": P2(1, 0), "x@2": P2(1, 0), **{u: P2(0, 1) for u in U}}
    st, co = decide(rs, 85, N, {}, served={}, wanted=sorted(U), covered=set(), granted=g, held=h, max_jobs=5, load_cap=16, urgent=U)
    assert co == ["ci-runner@1", "web-runner@1"], (st, co)
    for u in co:
        rs[u] = P2(0, 0)
    U2 = {"ci-runner@1", "ci-runner@2", "ci-runner@3", "ci-runner@4"}
    st, co = decide(rs, 85, N + 10, {u: N for u in co}, served={}, wanted=["ci-runner@2", "ci-runner@3", "ci-runner@4"],
                    covered={"ci-runner@1"}, granted=g, held=h, max_jobs=5, load_cap=16, urgent=U2)
    assert co == [], (st, co)
    # ... and the hold is bounded: after URGENT_HOLD_S the next shard goes, still under max_jobs
    rs["ci-runner@1"] = P2(1, 0)
    st, co = decide(rs, 85, N + 130, {}, served={}, wanted=["ci-runner@2", "ci-runner@3", "ci-runner@4"],
                    covered=set(), granted=g, held=h, max_jobs=5, load_cap=16, urgent=U2 - {"ci-runner@1"}, hold_s=120)
    assert co == ["ci-runner@2"], (st, co)
    # VERIFIER B 12/12 (2): a topics-app PR job on a light runner does not block a pn- shard over the load cap
    rs = {"ci-runner@l1": P2(1, 0), "zenocms-runner@1": P2(1, 0), "ci-runner@1": P2(0, 1)}
    st, co = decide(rs, 30, N, {}, served={}, wanted=["ci-runner@1"], covered=set(), held={}, max_jobs=5, load_cap=24,
                    urgent={"ci-runner@1"})
    assert co == ["ci-runner@1"], (st, co)
    # a hold ends when its unit is paused without a job: the sibling is not blocked by a dead admission
    h = {"ci-runner@2": N}
    rs = {"x@1": P2(1, 0), "ci-runner@2": P2(0, 1), "ci-runner@1": P2(0, 1)}
    st, co = decide(rs, 85, N + 5, {}, served={}, wanted=["ci-runner@1"], covered=set(), held=h, max_jobs=5, load_cap=16,
                    urgent={"ci-runner@1"})
    assert co == ["ci-runner@1"] and "ci-runner@2" not in h, (st, co, h)
    # VERIFIER C 12/12 (a3): an awake idle runner holds a place in the urgent count. 3 running + web-runner@1 awake
    # (urgent, admitted and held, so it is not given up) = 4 of 5: only one more urgent wakes, never 6/5
    U = {"web-runner@1", "ci-runner@1", "zen-runner@1"}
    rs = {"a@1": P2(1, 0), "b@1": P2(1, 0), "c@1": P2(1, 0), "web-runner@1": P2(0, 0),
          "ci-runner@1": P2(0, 1), "zen-runner@1": P2(0, 1)}
    st, co = decide(rs, 85, N, {"web-runner@1": N}, served={}, wanted=["ci-runner@1", "zen-runner@1"], covered=set(),
                    granted={"web-runner@1"}, held={"web-runner@1": N}, max_jobs=5, load_cap=16, urgent=U)
    assert co == ["ci-runner@1"] and "web-runner@1" not in st, (st, co)
    # VERIFIER C 12/12 (b5): a shard admitted by the ordinary wake loop over the load cap is held too, so on the next tick
    # (awake, job not started) its sibling still waits
    U = {"ci-runner@0", "ci-runner@1", "ci-runner@2"}
    rs = {u: P2(0, 1) for u in U}
    g, h = set(), {}
    st, co = decide(rs, 85, N, {}, served={}, wanted=sorted(U), covered=set(), granted=g, held=h, max_jobs=5, load_cap=16, urgent=U)
    assert co == ["ci-runner@0"] and "ci-runner@0" in h, (st, co, h)
    rs["ci-runner@0"] = P2(0, 0)
    st, co = decide(rs, 85, N + 5, {"ci-runner@0": N}, served={}, wanted=["ci-runner@1", "ci-runner@2"], covered=set(),
                    granted=g, held=h, max_jobs=5, load_cap=16, urgent=U - {"ci-runner@0"})
    assert co == [], (st, co, h)
    # VERIFIER D 12/12 (d1): a runner woken by the ordinary loop in this tick counts in the urgent places. Load 85, nothing
    # running, six urgent units of six repos: 5 woken, never 6/5
    U = [f"r{i}-runner@1" for i in range(6)]
    st, co = decide({u: P2(0, 1) for u in U}, 85, N, {}, served={}, wanted=U, covered=set(), granted=set(), held={},
                    max_jobs=5, load_cap=16, urgent=set(U))
    assert len(co) == 5, (st, co)
    # (e6) hand-launched suites count too: with extra=3 only 2 of the six urgent units wake (3 + 2 = 5, never 8/5).
    # With this every term of `taken` (active, extra, awake, cont, pinned, stuck idle) has a case of its own.
    st, co = decide({u: P2(0, 1) for u in U}, 85, N, {}, served={}, wanted=U, covered=set(), granted=set(), held={},
                    max_jobs=5, load_cap=16, urgent=set(U), extra=3)
    assert len(co) == 2, (st, co)
    # @covers GATE-27
    # LOW-PRIORITY LOAD (01/01/2027 21:12Z): a bench in offload.slice, load1 34 over the cap of 24, 1 job of 10: the client runner
    # with a job queued stayed paused. CI's own tasks are 5.
    def settled(load, outside):
        low = {}
        for t in range(0, 600, 2):
            g = gate_load(load, low, N + t, sample=lambda: outside)
        return g
    lowp = {"quadra-runner@1": {"worker": True, "stopped": False}, "zenocms-runner@1": {"worker": False, "stopped": True}}
    wake = lambda load: decide(lowp, load, N, {}, served={}, wanted=["zenocms-runner@1"], covered=set(), granted=set(), held={},
                               max_jobs=10, load_cap=24, cap_state={})[1]
    assert wake(34) == [], "the plain load1 keeps it paused (proves the test sees the bug)"
    assert wake(settled(34, 5)) == ["zenocms-runner@1"], "offload tasks are not load for CI"
    assert wake(settled(44, 30)) == [], "CI alone over the cap still closes the gate, whatever offload does"
    assert settled(34, None) == 34 and settled(10, 18) == 10, "no offload task: load1 as it is; never above load1"
    assert gate_load(34, {}, N, sample=lambda: 5) == 34, "right after a start the gate is as strict as before"
    with tempfile.TemporaryDirectory() as d:
        for rel, tids in (("", "1 2"), ("ci.slice/a", "3 4 5"), ("offload.slice/j", "6 7")):
            os.makedirs(f"{d}/cg/{rel}", exist_ok=True)
            open(f"{d}/cg/{rel}/cgroup.threads", "w").write("\n".join(tids.split()))
        for tid, c in zip("1234567", "SDRSRRR"):
            os.makedirs(f"{d}/proc/{tid}")
            open(f"{d}/proc/{tid}/stat", "w").write(f"{tid} (a) b) {c} 1 1")
        seen = []
        for populated in (1, 0):
            open(d + "/cg/offload.slice/cgroup.events", "w").write(f"populated {populated}\nfrozen 0\n")
            seen.append(running_outside(d + "/cg/offload.slice", d + "/cg", d + "/proc"))
        assert seen == [3, None] and running_outside("", d + "/cg", d + "/proc") is None, seen
    # HYSTERESIS (12/12 03:34-03:46Z): 3 jobs running, two zenocms runners idle, load1 swinging around cap 16.
    # Each tick applies the decision; the runners must change state at most once, not every tick.
    def replay(loads, cap_state, wanted=None, urgent=None):
        r = {"a@1": {"worker": True, "stopped": False}, "a@2": {"worker": True, "stopped": False},
             "a@3": {"worker": True, "stopped": False}, "z@1": {"worker": False, "stopped": False},
             "z@2": {"worker": False, "stopped": False}}
        flips, la, t = 0, {}, N
        for ld in loads:
            t += 5
            st, co = decide(r, ld, t, la, served={}, wanted=wanted, covered=set(), granted=set(), held={},
                            max_jobs=5, load_cap=16, urgent=urgent, cap_state=cap_state)
            for u in st:
                if not r[u]["stopped"]:
                    r[u]["stopped"] = True; flips += 1
            for u in co:
                if r[u]["stopped"]:
                    r[u]["stopped"] = False; flips += 1; la[u] = t
        return flips, r
    osc = [15, 17] * 20
    f, r = replay(osc, {})
    assert f <= 2 and r["z@1"]["stopped"] and r["z@2"]["stopped"], ("oscillation must not flap", f)
    assert replay(osc, None)[0] >= 20, "the plain cap flaps on the same series (proves the test sees the bug)"
    f, r = replay([17] * 10, {})
    assert r["z@1"]["stopped"] and r["z@2"]["stopped"] and f == 2, ("steadily above: paused", f)
    cs = {}
    replay([17] * 5, cs)
    f, r = replay([12] * 5, cs)
    assert not r["z@1"]["stopped"] and not r["z@2"]["stopped"], "steadily below: resumed"
    # pn- job with high load and the throttle on: woken at once, as with the plain cap
    rq = {"a@1": {"worker": True, "stopped": False}, "a@2": {"worker": True, "stopped": False},
          "ci-runner@1": {"worker": False, "stopped": True}}
    for ld in (48, 15):                 # 15: inside the band, still throttled for ordinary admissions
        st, co = decide(rq, ld, N, {}, served={}, wanted=["ci-runner@1"], covered=set(), granted=set(), held={},
                        max_jobs=5, load_cap=16, urgent={"ci-runner@1"}, cap_state={"throttled": True})
        assert co == ["ci-runner@1"], (ld, st, co)
        g = {"ci-runner@1"}             # next tick: awake idle, its job about to arrive, it keeps its place
        rq2 = dict(rq, **{"ci-runner@1": {"worker": False, "stopped": False}})
        st, co = decide(rq2, ld, N + 5, {"ci-runner@1": N}, served={}, wanted=[], covered={"ci-runner@1"}, granted=g,
                        held={}, max_jobs=5, load_cap=16, urgent=set(), cap_state={"throttled": True})
        assert "ci-runner@1" not in st, (ld, st, co)
    # @covers GATE-27
    # DATA WAKES (12/12 07:48:27-07:52Z): zenocms-runner@1 paused at load 18-27 with 3 jobs running; every ~42 s the
    # broker's empty answer (242 bytes) reached its socket, the probe woke it, decide() paused it again 12 s later.
    # Same loop as main(): pending from wake_on_data, decide, apply, probe budget spent and reset as main() does.
    def data_replay(loads, data, queue_known, worker_on=None):
        r = {"a@1": {"worker": True, "stopped": False}, "a@2": {"worker": True, "stopped": False},
             "a@3": {"worker": True, "stopped": False}, "z@1": {"worker": False, "stopped": False}}
        flips, la, t, paused, probes, hold, started = 0, {}, N, {}, {}, {}, False
        for i, ld in enumerate(loads):
            t += 2
            nb = data.get(i, 0) if r["z@1"]["stopped"] else 0
            if worker_on is not None and i >= worker_on and not r["z@1"]["stopped"]:
                r["z@1"]["worker"] = started = True
            z = r["z@1"]
            z["pending"] = z["stopped"] and wake_on_data(nb, t - paused.get("z@1", 0), probes.get("z@1", 0),
                                                         queue_known=queue_known)
            z["hold"] = t < hold.get("z@1", 0)
            st, co = decide(r, ld, t, la, served={}, wanted=[] if queue_known else None, covered=set(), granted=set(),
                            held={}, max_jobs=5, load_cap=16, cap_state={})
            for u in st:
                if not r[u]["stopped"]:
                    r[u]["stopped"] = True; flips += 1; paused[u] = t
            for u in co:
                if r[u]["stopped"]:
                    if r[u].get("pending"):
                        hold[u] = t + HOLD_S
                        if nb < REAL_MSG_MIN:
                            probes[u] = probes.get(u, 0) + 1
                    else:
                        probes[u] = 0
                    r[u]["stopped"] = False; flips += 1; la[u] = t
        return flips, started
    loads = [18 + (i % 10) for i in range(120)]            # 4 minutes at load 18-27
    empty = {21: 242, 42: 240, 63: 242, 84: 241, 105: 242}
    f, _ = data_replay(loads, empty, True)
    assert f == 1, ("oscillation: empty answers must not wake a paused runner with the queue known", f)
    assert data_replay(loads, empty, False)[0] >= 3, "without the queue the probe still wakes once (proves the replay)"
    # a job message (570 bytes) to a paused runner at load 27: woken that tick, its Worker starts, it is not re-paused
    f, started = data_replay(loads, {30: 570}, True, worker_on=32)
    assert started and f == 2, ("a job assigned to a paused runner must start", f, started)
    print("selftest ok")


def log(msg):
    line = time.strftime("%Y-%m-%d %H:%M:%S ") + msg
    print(line, flush=True)
    try:
        with open(LOG, "a") as f:
            f.write(line + "\n")
    except OSError:
        pass


def unit_of(pid):
    try:
        cg = open(f"/proc/{pid}/cgroup").read()
    except OSError:
        return None
    m = re.search(r"/([^/\n]*runner@?[^/\n]*\.service)\s*$", cg, re.M)
    return m.group(1) if m else None


def scan():
    """Per ogni runner con un Listener: Listener, Worker, processi dentro il cgroup."""
    rs = {}
    for p in filter(str.isdigit, os.listdir("/proc")):
        try:
            comm = open(f"/proc/{p}/comm").read().strip()
        except OSError:
            continue
        if comm not in ("Runner.Listener", "Runner.Worker"):
            continue
        u = unit_of(p)
        if not u:
            continue
        r = rs.setdefault(u, {"worker": False, "stopped": False, "listener": None, "worker_age": 0.0})
        if comm == "Runner.Worker":
            r["worker"] = True
            r["worker_age"] = max(r["worker_age"], proc_age(p))
        else:
            r["listener"] = int(p)
            try:
                r["stopped"] = open(f"/proc/{p}/stat").read().rsplit(")", 1)[1].split()[0] == "T"
            except (OSError, IndexError):
                pass
    return rs


def pending_data(pid):
    """Byte arrivati e non ancora letti nei socket TCP stabiliti del processo (rx_queue; 0 = niente, vale come False): per un
    Listener di GitHub e' la risposta del broker, quindi forse un job. Solo Linux (/proc/net/tcp); altrove 0."""
    tot = 0
    try:
        inodes = set()
        for fd in os.listdir(f"/proc/{pid}/fd"):
            try:
                link = os.readlink(f"/proc/{pid}/fd/{fd}")
            except OSError:
                continue
            if link.startswith("socket:["):
                inodes.add(link[8:-1])
        if not inodes:
            return 0
        for path in ("/proc/net/tcp", "/proc/net/tcp6"):
            try:
                rows = open(path).read().splitlines()[1:]
            except OSError:
                continue
            for line in rows:
                c = line.split()
                if len(c) > 9 and c[3] == "01" and c[9] in inodes:
                    tot += int(c[4].split(":")[1], 16)
    except OSError:
        pass
    return tot


def recent_log(pid, secs=None):
    """True se il Listener ha scritto nel suo _diag da meno di `secs`: sta lavorando (ha preso un messaggio, chiuso un job)."""
    secs = QUIET_S if secs is None else secs
    try:
        d = os.path.join(os.readlink(f"/proc/{pid}/cwd"), "_diag")
        newest = max(os.path.getmtime(os.path.join(d, f)) for f in os.listdir(d) if f.startswith("Runner_"))
        return time.time() - newest < secs
    except (OSError, ValueError):
        return False


def taking_job(pid, secs=None, tail=65536):
    """recent_log() narrowed to a job being taken: the log was written in the last `secs` (QUIET_S) AND its last job event
    is an 'Acknowledging runner request' with no end of that same job after it (finished, refused, or its first renewal
    lost; runner 2.338.2). From the
    acknowledgement to the Worker (~2 s) a freeze can leave the job acquired and never run (23/11, Zeno run 45107953165).
    Right after a job ends it is False even with the log just written; it never holds longer than recent_log() would, so a
    stale acknowledgement cannot pin a runner. Unreadable log: same answer as recent_log()."""
    if not recent_log(pid, secs):
        return False
    try:
        d = os.path.join(os.readlink(f"/proc/{pid}/cwd"), "_diag")
        f = max((os.path.join(d, x) for x in os.listdir(d) if x.startswith("Runner_")), key=os.path.getmtime)
        with open(f, "rb") as fh:
            fh.seek(max(os.path.getsize(f) - tail, 0))
            s = fh.read().decode("utf-8", "replace")
    except (OSError, ValueError):
        return True
    acked = s.rfind("Acknowledging runner request '")
    if acked < 0:
        return False
    # Only the end of THIS job frees the runner. The next job is acknowledged while the Worker of the previous one is still
    # closing, whose "finished" line then comes last: read as free, the runner was paused with the job in hand (01/01
    # 19:11:02Z, quadra-runner@2, 11 minutes: GitHub gave the job up after 10).
    job = re.escape(s[acked:].split("'", 2)[1])
    return not re.search(rf"(Worker finished for job|Unable to renew job request for job|Job message already acquired) '?{job}\b", s[acked:])


def acquiring(pid):
    """A job acknowledged and not started nor dropped, with the log written in the last ACQUIRE_S: never pause it."""
    return taking_job(pid, ACQUIRE_S)


def busy_check(yields_place):
    """What holds a Listener from a pause: for a unit that yields, only a job being taken; for the others any fresh log
    line too. Both hold through a slow acquisition (ACQUIRE_S)."""
    return acquiring if yields_place else (lambda pid: recent_log(pid) or acquiring(pid))


def proc_state(pid):
    """One-letter state of the process from /proc/<pid>/stat ('T' = stopped); '' if it is gone or unreadable."""
    try:
        return open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()[0]
    except (OSError, IndexError):
        return ""


def freeze(pid, between=None, busy=None, wait=50, step=0.01):
    """SIGSTOP al Listener e SUBITO dopo si rilegge: se tra l'ultimo controllo e il congelamento e' arrivato un dato nel socket o ha
    scritto nel log (sta prendendo un job: 23/11 03:53:48), SIGCONT al volo e ritorna False. Misurato il 23/11 su quadra: un Listener
    fermato dopo che ha acquisito il job lo tiene `in_progress` senza che nessuno lo esegua (con SIGSTOP si recupera riprendendolo,
    con systemctl stop il job e' perso: nemmeno un riavvio lo riprende). `between` serve solo al selftest per simulare l'arrivo."""
    os.kill(pid, signal.SIGSTOP)
    if between:
        between()
    # SIGSTOP is delivered when the scheduler gets to the process, not when kill() returns: until /proc says T the
    # Listener can still read a job or write its log after the check below, and stay frozen with the job acquired. The
    # check runs only once it is stopped; not stopped within wait * step seconds: resumed and reported as not frozen.
    for _ in range(wait):
        if proc_state(pid) == "T":
            break
        time.sleep(step)
    else:
        try:
            os.kill(pid, signal.SIGCONT)
        except OSError:
            pass
        log(f"pid {pid} non fermo dopo {wait * step:.1f} s dal SIGSTOP: ripreso, pausa non fatta")
        return False
    if pending_data(pid) or (busy or recent_log)(pid):
        os.kill(pid, signal.SIGCONT)
        return False
    return True


def manual_suites():
    """Suite Playwright lanciate con systemd-run (unit run-uNNN.service) da agenti sulla macchina."""
    n = set()
    for p in filter(str.isdigit, os.listdir("/proc")):
        try:
            cg = open(f"/proc/{p}/cgroup").read()
            if "/run-u" in cg and "playwright" in open(f"/proc/{p}/cmdline").read() and "test" in open(f"/proc/{p}/cmdline").read():
                n.add(re.search(r"(run-u\d+\.service)", cg).group(1))
        except (OSError, AttributeError):
            pass
    return len(n)


def proc_age(pid):
    """Seconds since the process started (0 if it is gone)."""
    try:
        start = int(open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()[19]) / os.sysconf("SC_CLK_TCK")
        return float(open("/proc/uptime").read().split()[0]) - start
    except (OSError, IndexError, ValueError):
        return 0.0


def ancestors(pid):
    """The pid and its parents up to PID 1: for a Listener, run-helper.sh and run.sh (or runsvc.sh), the runner itself."""
    out = set()
    while pid and pid > 1 and pid not in out:
        out.add(pid)
        try:
            pid = int(re.search(r"^PPid:\s*(\d+)", open(f"/proc/{pid}/status").read(), re.M).group(1))
        except (OSError, AttributeError):
            break
    return out


def kill_job(unit, listener, why, dry):
    """SIGKILL to every process of the runner's cgroup except the Listener and its parents: the Worker, its steps and the
    orphans they left (a native tsc whose node wrapper died is reparented to PID 1 but stays in the cgroup). No name is spared:
    the old list (bash, sh, sleep) let an orphan `bash` busy loop live forever."""
    keep = ancestors(listener) if listener else set()
    n = 0
    for p, c in cgroup_procs(unit):
        if p in keep:
            continue
        log(f"{why} {unit}: {c} pid {p}: kill")
        n += 1
        if not dry:
            try:
                os.kill(p, signal.SIGKILL)
            except OSError:
                pass
    return n


def cgroup_procs(unit):
    out = []
    for p in filter(str.isdigit, os.listdir("/proc")):
        if unit_of(p) == unit:
            try:
                out.append((int(p), open(f"/proc/{p}/comm").read().strip()))
            except OSError:
                pass
    return out


def _service_env():
    """Load ci-governor.service's Environment= (drop-ins included) into this process and recompute the knobs."""
    global MAX_JOBS, LOAD_CAP, EXEMPT, PRIORITY
    try:
        out = subprocess.run(["systemctl", "show", "-p", "Environment", "--value", "ci-governor"],
                             capture_output=True, text=True, timeout=5).stdout.split()
    except (OSError, subprocess.SubprocessError):
        return
    env = dict(x.split("=", 1) for x in out if "=" in x)
    MAX_JOBS = int(env.get("CI_MAX_JOBS", MAX_JOBS))
    LOAD_CAP = float(env.get("CI_LOAD_CAP", LOAD_CAP))
    if "CI_EXEMPT" in env:
        EXEMPT = _exempt_set(env["CI_EXEMPT"])
    if "CI_PRIORITY" in env:
        PRIORITY = {k.strip(): int(v) for k, v in (x.split(":") for x in env["CI_PRIORITY"].split(",") if ":" in x)}


def main():
    if "--selftest" in sys.argv:
        return selftest()
    dry = "--dry-run" in sys.argv
    if ("--status" in sys.argv or dry) and "INVOCATION_ID" not in os.environ:
        _service_env()                              # a shell has no drop-ins: it printed "6/2" with the real cap at 5
    rs = scan()
    if "--resume" in sys.argv:                      # ExecStopPost: mai Listener lasciati in pausa
        for r in rs.values():
            if r["listener"] and r["stopped"]:
                os.kill(r["listener"], signal.SIGCONT)
        return
    token = read_token()
    if "--status" in sys.argv:
        for u, r in sorted(rs.items()):
            print(f"{u:34} worker={int(r['worker'])} listener_fermo={int(r['stopped'])} priorita={tier_of(u)}{' (esente)' if is_exempt(u) else ''}")
        print(f"load1={os.getloadavg()[0]:.1f} job in corso={sum(r['worker'] for u, r in rs.items() if not is_exempt(u))}/{MAX_JOBS}")
        if token:                                   # one synchronous round: what the governor would see right now
            w = QueueWatch(token, extra_repos=runner_repos(rs), cache_file=QUEUE_CACHE)
            w.round()
            snap, _ = w.view()
            for repo, labels, private, jid in snap[1]:
                print(f"in coda: {repo} {sorted(labels)} job {jid}")
            gov, _ = lane_split(rs, w.view()[1])
            wanted, covered, n = queue_wants(w, rs, gov, time.time(), {})
            if wanted is not None:
                wanted = sorted(wanted, key=tier_of)
            print(f"job in coda {n}, da svegliare {wanted}, svegli con un job in arrivo {sorted(covered or ())}")
        else:
            print(f"coda di GitHub: nessun token in {GH_TOKEN_FILE}")
        return
    last_awake, idle_since, last_load, served, granted, held, cap_state = {}, {}, 0, {}, set(), {}, {}
    mem_state, low_state = {}, {}
    paused_at, probes, hold_until = {}, {}, {}
    try:                                            # un riavvio non azzera l'attesa di chi e' fermo da ore
        served = {k: float(v) for k, v in json.load(open(STATE)).items()}
    except (OSError, ValueError):
        pass
    for u in rs:
        served.setdefault(u, time.time())
    log(f"avvio: tetto {MAX_JOBS} job, load1 massimo per ammetterne di nuovi {LOAD_CAP}, sveglio almeno {ROTATE_S} s, fame dopo {STARVE_S} s, esenti {sorted(EXEMPT)}")
    watch, worker_since, q_seen, q_ignored = None, {}, {}, {}
    if token:
        watch = QueueWatch(token, extra_repos=runner_repos(rs), cache_file=QUEUE_CACHE)
        watch.start()
        log(f"coda di GitHub: letta ogni {QUEUE_HOT_S} s (repo attivi) / {QUEUE_COLD_S} s (gli altri), sveglio chi ha un job in coda")
    else:
        log(f"coda di GitHub: nessun token in {GH_TOKEN_FILE}, solo le regole senza coda")

    def resume_all(*_):
        for r in scan().values():
            if r["listener"] and r["stopped"]:
                os.kill(r["listener"], signal.SIGCONT)
        log("fine: tutti i Listener ripresi")
        sys.exit(0)
    signal.signal(signal.SIGTERM, resume_all)
    # un riavvio non deve ereditare Listener rimasti in pausa dalla vita prima
    for r in rs.values():
        if r["listener"] and r["stopped"] and not dry:
            os.kill(r["listener"], signal.SIGCONT)
    while True:
        now = time.time()
        rs = scan()
        for u in list(last_awake):
            if u not in rs or rs[u]["stopped"]:
                last_awake.pop(u, None)
        raw_load = os.getloadavg()[0]
        load1 = gate_load(raw_load, low_state, now)
        load_txt = f"load1 {load1:.1f}" + (f" senza offload, {raw_load:.1f} in tutto" if low_state else "")
        try:
            avail_gb, swap_gb = meminfo_gb()
        except (OSError, KeyError, ValueError):
            avail_gb, swap_gb = 99.0, 0.0
        was_tight = mem_state.get("tight", False)
        psi = psi_memory_some()
        mem_tight = mem_gate(avail_gb, swap_gb, mem_state, psi=psi)
        if mem_tight != was_tight:
            log(f"memoria {'stretta: niente job nuovi' if mem_tight else 'tornata libera'} (MemAvailable {avail_gb:.1f} GB, swap usato {swap_gb:.1f} GB, PSI some {psi})")
        gov, merge = lane_split(rs, watch.view()[1] if watch else None)
        for u in merge:                             # a merge runner left paused by an earlier life or by hand: wake it, never pause it
            if rs[u]["stopped"] and not dry:
                log(f"riprendo {u}: runner della coda di merge, il governatore non lo pausa")
                os.kill(rs[u]["listener"], signal.SIGCONT)
                rs[u]["stopped"] = False
        for u, r in gov.items():
            if not r["stopped"] and not r["worker"]:
                last_awake.setdefault(u, now)
        for u, r in rs.items():                     # when each job started: a job started after the view is not queued any more
            if r["worker"]:
                worker_since.setdefault(u, now)
            else:
                worker_since.pop(u, None)
        urgent = set()
        wanted, covered, queued = queue_wants(watch, rs, gov, now, worker_since, q_seen, q_ignored, urgent=urgent)
        # JOB IN MANO (23/11): chi ha un dato non letto o ha scritto nel log da pochi secondi sta prendendo un job
        yields = yielding(gov, wanted, urgent, tier_of)    # YIELD (15/12): see yielding()
        for u, r in gov.items():
            r["pending"] = False
            r["hold"] = now < hold_until.get(u, 0)
            if r["worker"]:
                probes.pop(u, None)
            elif r["stopped"]:                      # congelato: un dato arrivato dopo la pausa e' la risposta del broker
                r["pending"] = wake_on_data(pending_data(r["listener"]), now - paused_at.get(u, 0), probes.get(u, 0),
                                            queue_known=wanted is not None, load1=load1)
            else:
                r["pending"] = pending_data(r["listener"]) or busy_check(u in yields)(r["listener"])
        extra = manual_suites()
        stop, cont = decide(gov, load1, now, last_awake, extra=extra, served=served, granted=granted, wanted=wanted, covered=covered,
                             tier=tier_of, urgent=urgent, held=held, cap_state=cap_state, mem_tight=mem_tight)
        for u in stop:
            fresh = scan().get(u)                   # ultimo sguardo prima di congelare: il job puo' essere arrivato adesso
            busy = busy_check(u in yields)
            if fresh and (fresh["worker"] or pending_data(fresh["listener"]) or busy(fresh["listener"])):
                log(f"non pauso {u}: sta prendendo un job ({load_txt})")
                hold_until[u] = now + HOLD_S
                continue
            why = (" per lasciare il posto a chi ha un job in coda" if wanted and u not in (covered or ())
                   else " fra due job, per un runner con precedenza migliore in coda" if u in yields else "")
            log(f"pausa {u}{why} (job in corso {sum(r['worker'] for r in gov.values())}+{extra} a mano/{MAX_JOBS}, {load_txt})")
            if not dry and not freeze(gov[u]["listener"], busy=busy):
                log(f"pausa di {u} annullata subito: nel momento del congelamento e' arrivato un dato (sta prendendo un job)")
                hold_until[u] = now + HOLD_S
                continue
            paused_at[u] = now                      # i probes NON si azzerano qui: l'ultima ripresa per dato conta ancora
            last_awake.pop(u, None)
        for u in cont:
            r = gov[u]
            if r["stopped"] and r["worker"]:
                motivo = " con un job in corso: il Listener non va lasciato fermo"
            elif r["stopped"] and r["pending"]:
                n = pending_data(r['listener'])
                motivo = f" per {n} byte arrivati dopo la pausa (puo' essere un job)"
                if load1 > DATA_LOAD_CAP:
                    motivo = f" per {n} byte in attesa da {int(now - paused_at.get(u, now))} s, limite di attesa col carico alto"
                hold_until[u] = now + HOLD_S
                if n < REAL_MSG_MIN:                # only the empty answer spends the probe budget
                    probes[u] = probes.get(u, 0) + 1
            elif wanted and u in wanted:
                motivo = f" per un job in coda su GitHub (in coda {queued})"
                probes[u] = 0
            elif u in granted:
                motivo = ' per fame (fermo da ' + str(int((now - served.get(u, now)) / 60)) + ' min)'
                probes[u] = 0
            else:
                motivo = ""
                probes[u] = 0                       # ripresa normale: una pausa futura ha di nuovo il suo giro di controllo
            log(f"riprendo {u}{motivo} (job in corso {sum(r['worker'] for r in gov.values())}+{extra} a mano/{MAX_JOBS}, {load_txt})")
            if not dry:
                os.kill(gov[u]["listener"], signal.SIGCONT)
            last_awake[u] = now
            if not (r["stopped"] and (r["worker"] or r["pending"])):
                served[u] = now                     # un salvataggio al volo non e' un turno: non toglie il posto a chi aspetta
        if cont:
            try:
                tmp = STATE + ".tmp"
                json.dump(served, open(tmp, "w")); os.replace(tmp, STATE)
            except OSError:
                pass
        # rete: runner senza job da REAP_GRACE s ma con processi rimasti; e un job oltre il suo tetto sul nodo.
        # Su TUTTI i runner, esenti compresi: l'esenzione vale per il tetto sui job in parallelo, non per gli orfani.
        for u, r in rs.items():
            if not r["listener"]:
                continue
            if r["worker"]:
                idle_since.pop(u, None)
                if r["worker_age"] > job_limit_s(u):
                    kill_job(u, r["listener"], f"job oltre il tetto ({int(r['worker_age'] / 60)} min > {int(job_limit_s(u) / 60)}) su", dry)
                continue
            if r["stopped"]:
                idle_since.pop(u, None)             # a frozen listener cannot take a job: the idle clock does not run
                continue
            # A resume restarts the clock: the listener needs time to pick up a job and start its Worker.
            t0 = max(idle_since.setdefault(u, now), last_awake.get(u, 0))
            if now - t0 < REAP_GRACE:
                continue
            # A Worker born between scan() and here is a live job: re-read before killing.
            if not dry and scan().get(u, {}).get("worker"):
                idle_since.pop(u, None)
                continue
            kill_job(u, r["listener"], f"orfano (runner senza job da {int(now - t0)} s) di", dry)
            idle_since[u] = now - REAP_GRACE + 30      # riprova fra 30 s, non a ogni giro
        if now - last_load >= 60:                      # il campione che prova il tetto (barra: log di 2 ore)
            last_load = now
            la = open("/proc/loadavg").read().split()
            nb = sum(1 for p in filter(str.isdigit, os.listdir("/proc"))
                     if (lambda c: c in ("chrome-headless", "headless_shell", "chrome"))(_comm(p)))
            try:
                with open(LOADLOG, "a") as f:
                    f.write(f"{time.strftime('%Y-%m-%dT%H:%M:%S%z')} load1={la[0]} load5={la[1]} load15={la[2]} "
                            f"job={sum(r['worker'] for r in gov.values())} amano={extra} listener_fermi={sum(r['stopped'] for r in gov.values())} "
                            f"browser={nb} memavail_gb={avail_gb:.1f} swap_gb={swap_gb:.1f} gate_load={load1:.2f}\n")
            except OSError:
                pass
        time.sleep(TICK)


def _comm(p):
    try:
        return open(f"/proc/{p}/comm").read().strip()
    except OSError:
        return ""


if __name__ == "__main__":
    main()
