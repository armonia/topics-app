#!/bin/bash
# Start prod server with auto-reload for both server and client
#
# ─── DOPO AVER MODIFICATO QUESTO FILE, RIAVVIA IL SUPERVISORE ──────────────
#
#     launchctl kickstart -k gui/$(id -u)/com.armonia.topics-server
#
# Non e' una raccomandazione di stile: bash legge uno script IN ESECUZIONE a
# OFFSET DI BYTE, non tutto in memoria. Inserire righe in mezzo a un file che
# sta girando sposta tutto cio' che viene dopo, e al prossimo comando che il
# processo va a rileggere puo' ritrovarsi a meta' di un'altra istruzione. Lo
# script vivo qui e' il supervisore di TUTTO — se si confonde, non riparte piu'
# niente.
#
# C'e' anche la ragione banale, che vale lo stesso: finche' non lo riavvii, la
# modifica non ha effetto. Il 20/08 questo processo era vivo da un giorno
# intero, quindi girava ancora la versione precedente di ogni riga qui sotto.
# pwd -P: topics-host starts this through the ~/Projects/topics-app symlink, and
# every path compared with what git reports (always resolved) must be resolved too.
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
# CODE_DIR: where this supervisor's own scripts come from. APP_DIR stays the checkout, which
# holds the state (data/, .env, certs) and is the git source.
#
# RELEASE MODE (scripts/release.sh): launchd starts this file from the checkout, and the
# checkout is exactly what agents touch (a branch moved, a half-written script). So the
# supervisor re-runs itself from the ready release `current` points at, an immutable folder,
# and every script it and the watcher call comes from there. Checked inline, not through
# release-run-dir.sh, so not even that file is read from the checkout. The release keeps this
# exact file alive until the next supervisor start (release.sh prune skips folders a live
# process runs from).
if [ -n "${TOPICS_SUPERVISOR_STATE_DIR:-}" ]; then
  CODE_DIR="$APP_DIR"; APP_DIR="$TOPICS_SUPERVISOR_STATE_DIR"
else
  CODE_DIR="$APP_DIR"
  _link="${TOPICS_RELEASES_DIR:-$HOME/.topics/releases}/current"
  if [ "${TOPICS_RELEASES:-1}" != 0 ] && [ -L "$_link" ] && _rel=$(cd "$_link" 2>/dev/null && pwd -P) \
     && [ -f "$_rel/.release-ok" ] && [ -f "$_rel/scripts/start-prod.sh" ]; then
    echo "[start-prod] supervisore dalla release $(basename "$_rel" | cut -c1-10), stato in $APP_DIR"
    TOPICS_SUPERVISOR_STATE_DIR="$APP_DIR" exec /bin/bash "$_rel/scripts/start-prod.sh" "$@"
  fi
fi
export TOPICS_SUPERVISOR_STATE_DIR="$APP_DIR"
cd "$APP_DIR"

# The production checkout stays on main: its post-checkout puts HEAD back and
# fails any branch move (scripts/git-hooks/live-checkout-post-checkout). Copied
# at every start so a lost hook comes back; only into the main working tree.
# It is also marked as production (topics.production), which is what
# scripts/live-checkout-check.sh asks before judging a checkout.
if [ "$(git rev-parse --path-format=absolute --git-dir 2>/dev/null)" = "$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" ]; then
  if [ "$(git config --bool topics.production 2>/dev/null)" != true ] && ! git config topics.production true; then
    # A contended config.lock: the launches below judge the checkout anyway
    # (TOPICS_PRODUCTION_CHECK=1) and the check raises the missing-marker alarm.
    echo "[start-prod] ATTENZIONE: non riesco a scrivere topics.production, il controllo giudica comunque"
  fi
fi
# This process and the watcher it starts are the production callers: the check
# judges the checkout even if the marker is gone (live-checkout-check.sh).
export TOPICS_PRODUCTION_CHECK=1
if [ "$(git rev-parse --path-format=absolute --git-dir 2>/dev/null)" = "$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" ] \
   && ! cmp -s scripts/git-hooks/live-checkout-post-checkout .git/hooks/post-checkout; then
  cp scripts/git-hooks/live-checkout-post-checkout .git/hooks/post-checkout && chmod +x .git/hooks/post-checkout \
    && echo "[start-prod] installed the live checkout guard (.git/hooks/post-checkout)"
fi

# ─── PATH hardening (2026-06-07) ───────────────────────────────────────────
# launchd hands this job a minimal PATH that does NOT include ~/.bun/bin, so the
# `bun --watch` invocation below failed with "bun: command not found" the moment
# the job was restarted — the server never came back up, and (because the PTY
# bridge is a child of the server) its parent-death watchdog then took the live
# Claude PTYs down with it. The old long-lived process only survived because it
# had been started under an interactive shell PATH that the plist no longer
# reproduces. Resolve bun (+ Homebrew/local) explicitly so a restart is always
# self-sufficient, regardless of the launchd environment.
export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

# ─── The server runs the Bun of .bun-version (2026-10-08) ──────────────────
# CI, the release and the tests run the version pinned in .bun-version; this
# Mac's global `bun` belongs to every other project too and stays where it is.
# scripts/pinned-bun.sh prints the pinned binary (scripts/install-bun.sh puts it
# in ~/.topics/bun), or the global one with a line in the log when that version
# is missing. The loop below asks again at every server launch, so a version
# change reaches the server with the reload that brings the code, without
# restarting this script. A checkout from before pinned-bun.sh existed falls
# back to the global one.
pinned_bun() { "$CODE_DIR/scripts/pinned-bun.sh" || command -v bun || echo "$HOME/.bun/bin/bun"; }
BUN="$(pinned_bun)"

# ─── Descrittori di file (2026-08-19) ──────────────────────────────────────
# launchd consegna a questo job il default di sistema: `maxfiles 256`. Una
# shell interattiva ne ha 1.048.576, quindi il server misurato a mano sembra
# sano e sotto launchd non lo e'.
#
# 256 non basta a questo processo nemmeno da fermo: tiene una WebSocket per
# ogni client aperto, un socket unix per ogni figlio (pty-bridge, ai-bridge,
# un server MCP per agente dispacciato), e le connessioni verso l'API. Con
# dieci agenti al lavoro sono gia' un centinaio prima di servire una pagina.
#
# COSA SUCCEDE QUANDO FINISCONO, ed e' il motivo per cui questa riga esiste:
# il processo NON muore e non scrive niente in log. Continua a lavorare sulle
# connessioni che ha gia' — gli agenti proseguono, il DB si aggiorna — ma ogni
# connessione NUOVA viene accettata e chiusa subito dopo l'handshake TLS. Dal
# di fuori e' un server vivo che non risponde: il client non riesce a
# riconnettersi e l'interfaccia resta ferma sull'ultimo stato che aveva, che e'
# esattamente il sintomo «devo aggiornare l'app per vedere lo stato giusto».
#
# Misurato il 19/08/2026 sul server di produzione: 287 descrittori aperti
# contro un tetto di 256, di cui 133 socket in stato CLOSED e 22 in CLOSE_WAIT
# — cioe' connessioni gia' finite che tenevano ancora il posto. Il conto
# cresceva di 4 ogni 45 secondi (~320/ora), quindi il blackout arrivava in meno
# di un'ora dall'avvio.
#
# Questo alza il TETTO, non ferma la perdita: il socket che resta appeso a una
# richiesta abortita e' un difetto suo, e ha la sua card. Ma senza questa riga
# la perdita diventa un'interruzione di servizio invece di un numero da
# guardare.
ulimit -n 65536 2>/dev/null || ulimit -n 10240 2>/dev/null || true
echo "[start-prod] descrittori disponibili: $(ulimit -n)"

# ─── Optional LOCAL env overrides (per-machine, NOT committed) ──────────────
# A developer's own machine can enable experimental server flags (e.g.
# TOPICS_AI_BRIDGE=1 to run the detached AI broker) by dropping `export FOO=bar`
# lines in ~/.topics-server-env. The file never exists on a downloaded/other
# install, so released builds stay clean — this line is a harmless no-op there.
# The base environment is saved first: the relaunch loop below restores it
# before every re-read, so a variable removed from the file does not outlive its line.
# shellcheck source=lib/server-env.sh
source "$CODE_DIR/scripts/lib/server-env.sh"
server_env_snapshot
[ -f "$HOME/.topics-server-env" ] && source "$HOME/.topics-server-env"

# Which server this supervisor starts is read at every launch from
# $TOPICS_HOME/server-engine (scripts/server-engine.ts). The pid file below is how
# `bun run server:rust` knows a supervisor that reads it is running.
ENGINE_HOME="${TOPICS_HOME:-$HOME/.topics}"

# Optional: proxy for Claude Code sessions opened OUTSIDE Topics (the Claude
# desktop app). `export TOPICS_EXTERNAL_PROXY_PORT=3350` in ~/.topics-server-env
# turns it on; unset (the default) nothing listens. The listener lives INSIDE the
# server process (server/services/external-proxy.ts), so there is nothing to
# start here: this only makes the state visible in the boot log. docs/ENV.md.
if [ -n "${TOPICS_EXTERNAL_PROXY_PORT:-}" ]; then
  echo "[start-prod] proxy for external Claude sessions requested on 127.0.0.1:${TOPICS_EXTERNAL_PROXY_PORT} (started by the server)"
fi

# ─── Single-instance guard (2026-05-11) ────────────────────────────────────
# Without this, every `launchctl bootout`/`bootstrap` cycle (or any glitchy
# `KeepAlive=true` restart) leaves a SECOND `start-prod.sh` running in
# parallel. Each instance spawns its own fswatch + bun --watch, so every
# real change fires N builds — AND fswatch can emit phantom events at a
# steady cadence (~10 s in our case), which manifested as "the app
# refreshes by itself every 10 seconds". Holding a PID lockfile keeps
# exactly one instance alive.
LOCKFILE="/tmp/topics-start-prod.lock"
if [ -f "$LOCKFILE" ]; then
  OLD_PID=$(cat "$LOCKFILE" 2>/dev/null)
  if [ -n "$OLD_PID" ] && [ "$OLD_PID" != "$$" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "[start-prod] Another instance is already running (PID $OLD_PID). Exiting."
    exit 0
  fi
  # Stale lockfile — clean up
  rm -f "$LOCKFILE"
fi
echo $$ > "$LOCKFILE"

# Atomic-write check: only proceed if we won the race
sleep 0.2
WINNER=$(cat "$LOCKFILE" 2>/dev/null)
if [ "$WINNER" != "$$" ]; then
  echo "[start-prod] Lost race to PID $WINNER. Exiting."
  exit 0
fi
mkdir -p "$ENGINE_HOME" && echo $$ > "$ENGINE_HOME/server-engine-supervisor"

# Clean up the lockfile + any child processes on exit so a future restart
# isn't blocked by a stale PID. SIGTERM from launchd (`bootout`) lands here.
SERVER_PIDFILE="/tmp/topics-server.pid"
# Set by cleanup so the restart-on-exit loop below STOPS relaunching on a real
# shutdown. Without this the loop would resurrect the server after teardown,
# making the script unkillable by SIGTERM (only SIGKILL would stop it — which
# bypasses server.ts gracefulShutdown and orphans the PTY bridge + claude
# children, the exact failure this script set out to avoid).
SHUTTING_DOWN=0
WATCH_SUPERVISOR_PID=""
cleanup() {
  # Drop the traps FIRST so the `exit` below doesn't re-enter cleanup through
  # the EXIT trap, and flag the loop to stop.
  trap - EXIT INT TERM
  SHUTTING_DOWN=1
  rm -f "$LOCKFILE" "$SERVER_PIDFILE"
  # SIGTERM the server child so server.ts gracefulShutdown runs (clean bridge
  # disconnect) rather than the child being orphaned.
  [ -n "$SERVER_PID" ] && kill -TERM "$SERVER_PID" 2>/dev/null
  [ -n "$WATCH_SUPERVISOR_PID" ] && kill -TERM "$WATCH_SUPERVISOR_PID" 2>/dev/null
  [ -n "$WATCH_SUPERVISOR_PID" ] && wait "$WATCH_SUPERVISOR_PID" 2>/dev/null
  # Wait for the server to finish its graceful shutdown, bounded. Returning at once is wrong under systemd
  # with KillMode=process (deploy/permanent-node/topics-lossless.conf): the unit counts as stopped when THIS
  # process exits, the next instance starts beside the old server, and the final SIGKILL of the stop no
  # longer reaches it. 240 s stays under the unit's TimeoutStopSec=300. After the bound only the server
  # child is killed: the detached ai-bridge broker must survive a restart.
  if [ -n "$SERVER_PID" ]; then
    _stop_wait="${TOPICS_STOP_WAIT_S:-240}"
    _waited=0
    while kill -0 "$SERVER_PID" 2>/dev/null && [ "$_waited" -lt "$_stop_wait" ]; do
      sleep 1
      _waited=$((_waited + 1))
    done
    kill -0 "$SERVER_PID" 2>/dev/null && kill -KILL "$SERVER_PID" 2>/dev/null
  fi
  # Kill our background watchers. NOTE: killing a watcher subshell does NOT reap
  # its `fswatch` grandchild, so we also pkill those by pattern.
  jobs -p | xargs -r kill 2>/dev/null
  pkill -P $$ 2>/dev/null
  pkill -f 'fswatch.*client/src' 2>/dev/null
  pkill -f 'fswatch.*[ /]server/' 2>/dev/null
  exit 0
}
trap cleanup EXIT INT TERM

# systemd watchdog (deploy/primary/): the server pings from its event loop, and on
# a stopped loop systemd sends SIGABRT to THIS process only (KillMode=process). A
# frozen server cannot answer SIGTERM and still holds the daemon lock, so it is
# killed here; the detached ai-bridge broker is another process and survives. The
# unit restarts (Restart=always).
on_watchdog() {
  echo "[start-prod] watchdog: the server stopped pinging, killing pid $SERVER_PID"
  [ -n "$SERVER_PID" ] && kill -KILL "$SERVER_PID" 2>/dev/null
  SERVER_PID=""
  exit 70
}
trap on_watchdog ABRT
# Builds, migrations and backoff take longer than the running server's window:
# wide while no server is up, narrowed again by the server once it is.
widen_watchdog() {
  [ -n "${NOTIFY_SOCKET:-}" ] && systemd-notify WATCHDOG_USEC=900000000 2>/dev/null
  return 0
}
widen_watchdog

# Reap watcher stragglers orphaned by a previously SIGKILL'd instance. `launchctl
# kickstart -k` SIGKILLs this script, bypassing the EXIT trap above, so each
# restart leaked the background fswatch LOOP SUBSHELLS (reparented to launchd,
# PPID 1) — and those respawn fswatch every 2 s forever, so 29 fswatch had piled
# up during the 2026-06-07 incident. Killing fswatch alone is not enough; we must
# kill the orphaned loop subshells too. The single-instance lock above means any
# other start-prod.sh process (PPID 1, not us) is a straggler.
for _p in $(pgrep -f '(topics-app|[.]topics/releases/[^/]*)/scripts/start-prod.sh' 2>/dev/null); do
  [ "$_p" = "$$" ] && continue
  [ "$(ps -o ppid= -p "$_p" 2>/dev/null | tr -d ' ')" = "1" ] && kill -9 "$_p" 2>/dev/null
done
pkill -f 'fswatch.*client/src' 2>/dev/null
pkill -f 'fswatch.*[ /]server/' 2>/dev/null

# A SIGKILL can orphan either layer of the server-watch tree. PID files let the
# next supervisor remove only processes whose command still names the expected
# script, avoiding a signal to an unrelated process after PID reuse.
stop_orphaned_watch_process() {
  local pidfile="$1" expected="$2" pid command
  [ -r "$pidfile" ] || return 0
  pid=$(cat "$pidfile" 2>/dev/null)
  [ -n "$pid" ] || return 0
  command=$(ps -o command= -p "$pid" 2>/dev/null)
  case "$command" in
    *"$expected"*)
      kill -TERM "$pid" 2>/dev/null
      for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.1
      done
      ;;
    *)
      rm -f "$pidfile"
      ;;
  esac
}

WATCH_SUPERVISOR_PIDFILE="${TOPICS_SERVER_WATCH_SUPERVISOR_PIDFILE:-/tmp/topics-server-watch-supervisor.pid}"
WATCH_PIDFILE="${TOPICS_SERVER_WATCH_PIDFILE:-/tmp/topics-server-watch.pid}"
stop_orphaned_watch_process "$WATCH_SUPERVISOR_PIDFILE" "server-watch-supervisor.sh"
stop_orphaned_watch_process "$WATCH_PIDFILE" "server-watch.sh"

# Client bundle: /public is a DEPLOY ARTIFACT, not a boot product (2026-07-13).
# The old unconditional `npx vite build` here rebuilt the client from the LIVE
# repo on every kickstart — which (a) kept the server DOWN for the whole build
# (minutes under launchd on a loaded box), and (b) shipped whatever WIP other
# sessions had in client/src, silently overwriting the clean-worktree build
# that the deploy flow rsyncs into /public (see CLAUDE.md: build SOLO da
# worktree pulito). Kickstart = server restart; the bundle only changes when a
# deploy deliberately replaces /public. Bootstrap-only fallback: build once if
# the bundle is missing entirely (fresh checkout).
if [ ! -f "$APP_DIR/public/index.html" ]; then
  echo "[start-prod] /public is empty — bootstrap client build"
  # A node that fits engines.node, not whatever launchd's PATH has first (see build-node.sh).
  if build_node=$(bash "$CODE_DIR/scripts/build-node.sh" "$APP_DIR"); then
    (export PATH="$(dirname "$build_node"):$PATH"; cd client && npx vite build 2>&1 | tail -3)
  else
    echo "[start-prod] $build_node"
  fi
fi

# ─── auto_vacuum=INCREMENTAL, once, with the server stopped (2026-10-01) ────
# A database born with auto_vacuum=NONE never gives free pages back to the
# disk, and only switches mode through a full VACUUM: minutes of write lock on
# a multi-GB file, so it runs HERE, before the loop below starts the server,
# never inside it. The script backs the file up first and skips on any doubt
# (already converted, file open in another process, free disk under 2x, a
# previous failure marker). Its exit code is ignored: the server starts anyway.
# A watcher reload does not come back through here, only a supervisor start.
"$BUN" run "$CODE_DIR/scripts/enable-incremental-vacuum.ts" \
  || echo "[start-prod] incremental-vacuum conversion failed (exit $?): starting the server anyway"

# ─── Client: STABLE bundle, no reload-on-source-change ─────────────────────
# The production app serves the /public bundle built once above. We deliberately
# do NOT watch client/src and auto-rebuild+reload. A vite build rewrites
# public/index.html, and Electron's asset-watcher then reloads EVERY window —
# blanking every pane (terminals repaint their xterm canvas, chats re-hydrate
# from the WS) on each rebuild. That is catastrophic whenever ANOTHER Claude
# session is editing client files: the running app flashes empty repeatedly
# (2026-06-22 incident — the symptom looked like empty/black panes).
#
# Live client hot-reload belongs in `bun run dev:client` (Vite HMR, see
# CLAUDE.md "Development"), NOT in this production launchd agent. To apply
# client source changes to the running app:
#   cd client && bun run build     # outDir ../public (client/vite.config.ts)
# then reload the app window.
#
# NON usare `launchctl kickstart -k` per questo. Diceva proprio così qui
# ("re-runs the initial `npx vite build` above, then Electron reloads once") e
# sono due cose false: quella build è dentro `if [ ! -f public/index.html ]`
# (riga 104), quindi su un'installazione con /public presente il kickstart non
# ricompila NIENTE — come spiega il blocco 95-103, scritto dopo, che l'ha resa
# condizionale apposta. E "Electron" è il guscio archiviato nella v2.0.0.
# Restava una procedura che costa un riavvio del server per zero effetto.

# ─── Server: STABLE run, no reload-on-source-change ────────────────────────
# The production server hosts LIVE Claude PTY sessions and every client's
# WebSocket. It must NOT restart itself when source changes. The previous
# behaviour watched server/** with fswatch and SIGTERM'd the server on every
# `.ts` save — which dropped ALL WebSockets (blanking every open pane) and the
# in-app Claude session connections. That is catastrophic whenever ANOTHER
# Claude session is actively editing server files: the running app flaps
# between reloads and panes show empty (2026-06-22 incident).
#
# Live hot-reload of server code belongs in `bun run dev:server` (see CLAUDE.md
# "Development"), NOT in this production launchd agent. To apply server source
# changes to the running app, reload it DELIBERATELY:
#   launchctl kickstart -k gui/$(id -u)/com.armonia.topics-server
# (`bun --watch` is also rejected: it restarts via SIGKILL, bypassing
# server.ts gracefulShutdown and orphaning the PTY bridge + claude children.)

# ─── Server hot-reload (OPT-IN, GRACEFUL) — 2026-07-18 ─────────────────────
# Default OFF → released/other installs stay byte-identical & STABLE. A dev
# machine can `export TOPICS_SERVER_WATCH=1` in ~/.topics-server-env to get hot
# reload done the SAFE way: on a server-source change we send SIGTERM to the
# running server so server.ts gracefulShutdown runs (clean singleton-lock
# release + bridge disconnect), and the restart loop below relaunches it — the
# new process re-acquires the lock cleanly and the ai-bridge broker + PTY-bridge
# sidecars reattach live chat/dispatch/terminal sessions (reload-resilience,
# landed after the 2026-06-22 incident). This is deliberately NOT `bun --watch`
# (SIGKILL → bypasses gracefulShutdown, races the lock) and NOT the old
# fswatch-on-every-save (no debounce → pane flap): fswatch is debounced 2s so a
# multi-file merge coalesces into ONE graceful reload. Only server/** + server.ts
# and the shared/ files the server imports count (source-only; runtime writes go
# to data/, ai-bridge/, /tmp, public/).
# Un server piu' giovane di questa soglia sta ancora dentro l'init: la porta
# HTTP non e' aperta, quindi non puo' rispondere a `restart-when-idle`.
BIRTH_GRACE_S=25

# RELEASE MODE (scripts/release.sh): the watcher stays, and skips every event while
# release-run-dir.sh says the server runs a release (server-watch.sh asks per event), so the
# switch and the way back need no restart of this supervisor.
if [ "${TOPICS_SERVER_WATCH:-0}" = "1" ]; then
  # The watcher has a separate supervisor because the server can stay healthy
  # after either server-watch.sh or fswatch exits. The wrapper reports every
  # exit and restarts with bounded backoff while this process remains alive.
  # BUN: the reload gate of server-watch.sh builds the server with its own Bun.
  BUN="$BUN" TOPICS_SERVER_WATCH_SCRIPT="$CODE_DIR/scripts/server-watch.sh" /bin/bash "$CODE_DIR/scripts/server-watch-supervisor.sh" "$APP_DIR" "$SERVER_PIDFILE" "$$" &
  WATCH_SUPERVISOR_PID=$!
fi

# Restart-on-CRASH loop. An UNEXPECTED server exit drops us out of `wait` and we
# relaunch after a delay; launchd KeepAlive=true is the outer backstop if
# start-prod.sh itself dies. A SIGTERM to THIS script (launchd `bootout`, or the
# parent cleanup) interrupts `wait`, runs cleanup → SHUTTING_DOWN=1 → exit, so
# the loop never relaunches on a real shutdown. There is no reload-on-edit: the
# server only comes back after a genuine crash.
#
# ─── Backoff esponenziale sui boot-failure (2026-08-17) ─────────────────────
#
# Prima il loop riavviava sempre dopo 1s fisso, senza distinzione tra un crash
# dopo ore di lavoro e un boot che muore subito. Il 17/08: 506 boot falliti in
# 10 minuti e 38 secondi (01:00:48 → 01:11:26), un tentativo al secondo, senza
# nessun freno. L'app era giù e nessuno lo sapeva finché un umano non se ne è
# accorto.
#
# Un server che muore in meno di BOOT_THRESHOLD secondi non ha mai risposto a
# nessuna richiesta: è un boot-failure, non un crash di produzione. Riavviare 1
# volta al secondo mille volte non cambia il motivo del guasto; il backoff
# invece dà tempo a un operatore di accorgersi e intervenire, e salva il log da
# un muro di righe identiche che nasconde l'errore originale.
#
# Sequenza: 2s, 4s, 8s, 16s, 30s (tetto). Ogni exit che dura meno di
# BOOT_THRESHOLD aumenta il contatore; un server che sopravvive almeno
# BOOT_THRESHOLD secondi azzera il backoff (era un vero crash, non un loop).
BOOT_THRESHOLD=10   # secondi: meno di questo = boot-failure
BACKOFF_DELAY=2     # ritardo iniziale dopo un boot-failure (secondi)
BACKOFF_MAX=30      # tetto del backoff (secondi)
_backoff_cur=0      # ritardo corrente; 0 = primo giro / nessun boot-failure recente

while [ "$SHUTTING_DOWN" != 1 ]; do
  widen_watchdog
  # LA CONFIGURAZIONE SI RILEGGE A OGNI AVVIO DEL SERVER, non solo la prima
  # volta. Il 16/09/2026 il proprietario ha aggiunto a ~/.topics-server-env le
  # variabili della posta e di Google; il `source` stava solo sopra questo loop,
  # quindi il server ricaricato dal watcher continuava a girare con l'ambiente
  # di ore prima e quelle variabili non esistevano per lui. Chi scrive nel file
  # si aspetta che un ricarico basti: gli serviva invece un riavvio di launchd.
  # Una variabile TOLTA dal file non resta: server_env_restore riporta
  # l'ambiente a quello salvato prima del primo source.
  # BUN OPTIONS ONLY WHILE THE FILE ASKS FOR THEM (2026-12-04). A
  # `BUN_OPTIONS=--cpu-prof` written there for a profiling session and then
  # removed stayed in this shell (see above) and every relaunch after it ran
  # under the CPU profiler. The profiler keeps every sampled stack until the
  # process exits, and a sampled closure keeps its whole scope: the server grew
  # ~150-500 MB a minute, 28 GB after 2.5 h, swap full. So the server never
  # inherits BUN_OPTIONS: it gets TOPICS_SERVER_BUN_OPTIONS, cleared here before
  # each source, which therefore lives exactly as long as its line in the file.
  # Restore first, then unset: the snapshot may itself carry
  # TOPICS_SERVER_BUN_OPTIONS (inherited from launchd), and restoring after
  # the unset would bring it back.
  server_env_restore
  unset TOPICS_SERVER_BUN_OPTIONS
  if [ -f "$HOME/.topics-server-env" ]; then
    # shellcheck source=/dev/null
    source "$HOME/.topics-server-env" || echo "[start-prod] ~/.topics-server-env non si legge: tengo l'ambiente di prima"
  fi
  # The Bun is asked again too, after the file: the checkout this launch runs
  # may pin another version, and a BUN written in the file does not win over it.
  BUN="$(pinned_bun)"
  # Every launch (boot, crash relaunch, restart-when-idle) runs only code fit
  # for production (live-checkout-check.sh: main, nothing foreign on it). When
  # the live checkout fails it, Topics does NOT stay off: it runs the last good
  # SHA from a detached tree with the live state (live-checkout-fallback.sh),
  # and the check has raised the alarm. Only if that tree cannot be made does
  # the live checkout run as is, which is the old behaviour.
  RUN_DIR="$APP_DIR"
  RUN_ENV=()
  RUN_RELEASE=""
  # Release mode first (scripts/release-run-dir.sh): an immutable folder, built and checked
  # before `current` moved to it, with the state kept here in APP_DIR. The checkout is then
  # only the git source, and what is dirty or on another branch in it does not matter.
  # TOPICS_STATE_ROOT is not a data instance (server/lib/data-dir.ts): sockets and secrets
  # stay those of the server that ran from the checkout, so the live bridges are re-adopted.
  if _rel=$("$CODE_DIR/scripts/release-run-dir.sh"); then
    RUN_DIR="$_rel"
    RUN_RELEASE="$_rel"
    RUN_ENV=(TOPICS_STATE_ROOT="$APP_DIR" TOPICS_PUBLIC_DIR="$RUN_DIR/public" TOPICS_LIVE_CHECKOUT="$APP_DIR"
      TOPICS_ALLOW_WORKTREE_PROD=1 TOPICS_RELEASE_CMD="$RUN_DIR/scripts/release.sh")
    echo "[start-prod] release $(basename "$RUN_DIR" | cut -c1-10) (state in $APP_DIR)"
    BUN="$("$RUN_DIR/scripts/pinned-bun.sh" 2>/dev/null || echo "$BUN")"
    # A release whose node_modules was emptied (disk cleaner, stray rm) would crash-loop on
    # "Cannot find module": restore it from the lockfile before the server starts.
    [ -f "$RUN_DIR/scripts/release-ensure-deps.sh" ] && /bin/bash "$RUN_DIR/scripts/release-ensure-deps.sh" "$RUN_DIR" "$BUN"
  elif ! _why=$("$CODE_DIR/scripts/live-checkout-check.sh" "$APP_DIR"); then
    if _fb=$("$CODE_DIR/scripts/live-checkout-fallback.sh" "$APP_DIR"); then
      RUN_DIR="$_fb"
      echo "[start-prod] $_why: parto da $RUN_DIR ($(git -C "$RUN_DIR" rev-parse --short HEAD))"
    else
      echo "[start-prod] $_why, e il ripiego non si costruisce: parto dal checkout com'e'"
    fi
  fi
  # The fallback tree runs with the live state, never a copy of its own.
  [ "$RUN_DIR" != "$APP_DIR" ] && [ ${#RUN_ENV[@]} = 0 ] && RUN_ENV=(TOPICS_DATA_DIR="$APP_DIR" TOPICS_PUBLIC_DIR="$APP_DIR/public" TOPICS_LIVE_CHECKOUT="$APP_DIR")
  # The Rust turn host of the tree about to run. Built when missing or older than
  # its sources, a no-op otherwise. Here and not above the loop because the tree can
  # change between launches (release, fallback). A build that cannot happen is
  # logged and the server starts anyway, on the older binary if there is one. A release builds
  # in the target dir every release shares (as release-turn-host.ts does), so only
  # its own crate compiles.
  if [ -f "$RUN_DIR/scripts/ensure-turn-host.sh" ]; then
    _turn_host_target=""
    [ -n "$RUN_RELEASE" ] && _turn_host_target="$(dirname "$RUN_RELEASE")/.turn-host-target"
    TOPICS_TURN_HOST_TARGET_DIR="$_turn_host_target" /bin/bash "$RUN_DIR/scripts/ensure-turn-host.sh" "$RUN_DIR" || echo "[start-prod] turn host not built: starting the server anyway"
  fi
  _boot_t="$(date +%s)"
  # The Rust server without Bun, only while the switch says so (off by default).
  ENGINE=bun
  if [ "$(cat "$ENGINE_HOME/server-engine" 2>/dev/null)" = rust ]; then
    # The program of THIS tree, by key (server-program.ts), or the previous one that passed
    # its health check, on the tree it passed on. Bun only when there is neither.
    if _program=$("$BUN" "$CODE_DIR/scripts/server-program.ts" pick "$RUN_DIR"); then
      ENGINE=rust
      _root="${_program#*$'\n'}"
      _program="${_program%%$'\n'*}"
      if [ "$_root" != "$RUN_DIR" ]; then
        RUN_DIR="$_root"
        # The state stays in APP_DIR whatever folder the previous program runs on.
        RUN_ENV=()
        [ "$RUN_DIR" = "${APP_DIR:-}" ] || RUN_ENV=(TOPICS_STATE_ROOT="${APP_DIR:-}" TOPICS_PUBLIC_DIR="$RUN_DIR/public"
          TOPICS_LIVE_CHECKOUT="${APP_DIR:-}" TOPICS_ALLOW_WORKTREE_PROD=1 TOPICS_RELEASE_CMD="$RUN_DIR/scripts/release.sh")
        # No boot check: the release in `current` is not the one about to run.
        RUN_RELEASE=""
      fi
    else
      env "${RUN_ENV[@]}" "$BUN" "$CODE_DIR/scripts/server-engine.ts" revert "${_program:-no Rust program to run}"
    fi
  fi
  if [ "$ENGINE" = rust ]; then
    echo "[start-prod] Rust server (without Bun); back with: bun run server:bun"
    if ! env "${RUN_ENV[@]}" "$BUN" "$CODE_DIR/scripts/server-engine.ts" backup; then
      # No copy, no Rust: the way back from a broken database is that file.
      env "${RUN_ENV[@]}" "$BUN" "$CODE_DIR/scripts/server-engine.ts" revert "database copy failed"
      sleep 1
      continue
    fi
    # The argument is for `ps`: release.sh prune keeps a release a live command line names.
    env -u BUN_OPTIONS "${RUN_ENV[@]}" TOPICS_RUST_SOLO=1 TOPICS_FRONT_ROOT="$RUN_DIR" "$_program" "$RUN_DIR/" &
  elif [ -n "${TOPICS_SERVER_BUN_OPTIONS:-}" ]; then
    echo "[start-prod] server with BUN_OPTIONS='${TOPICS_SERVER_BUN_OPTIONS}' (from ~/.topics-server-env)"
    env "${RUN_ENV[@]}" BUN_OPTIONS="$TOPICS_SERVER_BUN_OPTIONS" "$BUN" run "$RUN_DIR/server.ts" &
  else
    env -u BUN_OPTIONS "${RUN_ENV[@]}" "$BUN" run "$RUN_DIR/server.ts" &
  fi
  SERVER_PID=$!
  echo "$SERVER_PID" > "$SERVER_PIDFILE"
  # Healthy in time and for its first minute, or Bun is selected again.
  if [ "$ENGINE" = rust ]; then
    (exec 9>&-; env "${RUN_ENV[@]}" "$BUN" "$CODE_DIR/scripts/server-engine.ts" check --pid "$SERVER_PID") &
  fi
  # The health check of a release lives HERE, on the real restart (release.sh switch only
  # moves `current` and asks for a restart, which may wait for the agents). A release that
  # does not answer healthz on its own commit within the boot window goes back to the
  # previous one (scripts/release-boot-check.sh: one check per release, logged).
  if [ -n "$RUN_RELEASE" ] && [ -f "$CODE_DIR/scripts/release-boot-check.sh" ]; then
    (exec 9>&-; SERVER_PIDFILE="$SERVER_PIDFILE" TOPICS_STATE_ROOT="$APP_DIR" /bin/bash "$CODE_DIR/scripts/release-boot-check.sh" "$(basename "$RUN_RELEASE")") &
  fi
  wait "$SERVER_PID"; code=$?
  # Re-check in case the SIGTERM raced in after `wait` returned but before the
  # trap set the flag — never relaunch once we're tearing down.
  [ "$SHUTTING_DOWN" = 1 ] && break
  # Before the next launch reads the switch: an unasked end is one of the signals that bring Bun back.
  if [ "$ENGINE" = rust ]; then
    env "${RUN_ENV[@]}" "$BUN" "$CODE_DIR/scripts/server-engine.ts" exited --code "$code"
  fi

  _exit_t="$(date +%s)"
  _lived=$(( _exit_t - _boot_t ))

  # Exit 137 = SIGKILL from OUTSIDE: nothing in this script or in server.ts
  # sends it (gracefulShutdown runs on SIGTERM). Measured 2026-09-06: three
  # such kills in one night, each cutting board turns mid-flight, and no
  # sender found in the test teardowns, the kernel log or the code. macOS
  # cannot say who signalled a process after the fact, so this snapshot is
  # taken the instant the child is reaped: a killer that is still a running
  # shell (`kill`, `pkill`, `launchctl kickstart`), and whoever else is on
  # :3333 at that moment, are the only two clues we can still collect.
  if [ "$code" -eq 137 ]; then
    echo "[$(date +%H:%M:%S)] server pid $SERVER_PID got SIGKILL (exit 137) after ${_lived}s — forensic snapshot:"
    ps -eo pid,ppid,etime,args 2>/dev/null | grep -Ei 'kill|kickstart|bootout' | grep -v grep | sed 's/^/    [ps] /' | head -20
    /usr/sbin/lsof -nP -iTCP:3333 2>/dev/null | sed 's/^/    [3333] /' | head -12
  fi

  if [ "$_lived" -lt "$BOOT_THRESHOLD" ]; then
    # Boot-failure: il server non ha raggiunto BOOT_THRESHOLD secondi di vita.
    if [ "$_backoff_cur" -lt "$BACKOFF_DELAY" ]; then
      _backoff_cur="$BACKOFF_DELAY"
    else
      _backoff_cur=$(( _backoff_cur * 2 ))
    fi
    [ "$_backoff_cur" -gt "$BACKOFF_MAX" ] && _backoff_cur="$BACKOFF_MAX"
    echo "[$(date +%H:%M:%S)] server exited after ${_lived}s (code $code) — boot-failure, riavvio tra ${_backoff_cur}s"
    sleep "$_backoff_cur"
  else
    # Crash dopo un avvio riuscito: azzera il backoff, breve pausa per non
    # intasare il log in caso di crash immediato post-avvio.
    _backoff_cur=0
    echo "[$(date +%H:%M:%S)] server exited after ${_lived}s (code $code) — relaunching in 1s"
    sleep 1
  fi
done
