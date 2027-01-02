#!/usr/bin/env bash
# start-test-server.sh — Avvia un server di test isolato.
#
# Lo usa il globalSetup di Playwright per far girare gli E2E contro un'istanza
# dedicata, con il suo SQLite sotto $DATA_DIR/topics.db.
#
# Porta e percorsi arrivano dall'AMBIENTE, con i default storici come fallback
# (13334 + /tmp/topics-test-data): è ciò che permette a più shard di girare
# insieme sulla stessa macchina, ognuno col suo server, il suo DB e i suoi
# socket. Chi chiama compone quell'ambiente in UN posto solo —
# `testServerEnv()` in tests/e2e/helpers/test-server.ts — e questo script si
# limita a colmare i buchi (`:-`), così un valore esplicito vince sempre.
#
# Il server legge BUN_PORT e DATA_DIR da environment (vedi server/utils.ts).

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# The server program: the one the caller names (CI downloads or builds it once, a
# release has its own), else built here. Before HOME moves below, or cargo loses
# its toolchain.
SERVER_BIN="${TOPICS_TEST_SERVER_BIN:-}"
if [ -z "$SERVER_BIN" ]; then
  # The program already downloaded for these very sources (server-program.ts). A release.sh of
  # before this one runs the smoke of a new release without naming it, and the hourly release
  # has no cargo in its PATH.
  KEY="$(bash "$REPO_ROOT/scripts/server-program-key.sh" "$REPO_ROOT" 2>/dev/null || true)"
  KEPT="${TOPICS_HOME:-$HOME/.topics}/server-rs/$KEY/topics-server-rs"
  if [ -n "$KEY" ] && [ -x "$KEPT" ] \
    && [ -z "$(git -C "$REPO_ROOT" status --porcelain -- native server-rs runtime/db/migrations 2>/dev/null)" ]; then
    SERVER_BIN="$KEPT"
  fi
fi
# A preview shows a page and proves nothing. When this computer has no program of these sources
# (CI builds them), it runs the newest one it has and says so, instead of compiling for twenty minutes.
if [ -z "$SERVER_BIN" ] && [ -n "${TOPICS_PREVIEW_ANY_SERVER:-}" ]; then
  NEWEST="$(ls -t "${TOPICS_HOME:-$HOME/.topics}"/server-rs/*/topics-server-rs 2>/dev/null | head -1 || true)"
  if [ -x "$NEWEST" ]; then
    echo "▸ this preview runs the newest server program on this computer, not the one of this checkout"
    SERVER_BIN="$NEWEST"
  fi
fi
if [ -z "$SERVER_BIN" ]; then
  cargo build --release --manifest-path "$REPO_ROOT/server-rs/Cargo.toml" --bin topics-server-rs
  SERVER_BIN="${CARGO_TARGET_DIR:-$REPO_ROOT/server-rs/target}/release/topics-server-rs"
fi

export BUN_PORT="${BUN_PORT:-13334}"
# The scratch root, CANONICAL — `/private/tmp` on macOS, `/tmp` on Linux. Same
# rule as `dataDirForPort` in tests/e2e/helpers/test-server.ts, and it has to
# hold here too: `${APP_DATA_DIR}/workspace` hangs off this directory, and the
# server spells a project bound by absolute path with its realpath. A raw root
# makes the same folder answer under two names (see that docstring). Only the
# FALLBACK is computed here: an explicit DATA_DIR from the caller still wins.
TMP_ROOT="$(cd /tmp && pwd -P)"
if [ "$BUN_PORT" = "13334" ]; then
  DEFAULT_DATA_DIR="${TMP_ROOT}/topics-test-data"
else
  DEFAULT_DATA_DIR="${TMP_ROOT}/topics-test-data-${BUN_PORT}"
fi
export DATA_DIR="${DATA_DIR:-$DEFAULT_DATA_DIR}"
# The machine-health round writes to ~/.topics unless told otherwise: without
# this a test server overwrote the live machines-health.json 20 s after boot.
export TOPICS_TOOLING_DIR="${TOPICS_TOOLING_DIR:-$DATA_DIR/tooling}"
# @covers E2E-ISO-01
# UNA VARIABILE SOLA, E BASTA COSI'.
#
# Qui c'era `export TOPICS_DATA_DIR="${TOPICS_DATA_DIR:-$DATA_DIR}"`: una
# riga-ponte che copiava un nome nell'altro perche' `DATA_DIR` la leggeva solo
# `scripts/lib/db/db.ts` e tutto il resto dello stato passava da `resolveStateDir`, che
# guardava solo `TOPICS_DATA_DIR`. Senza il ponte, i server di test scrivevano
# `topics.json`, `unread.json`, `uploads/`, `context-files/`, `messages/` e
# `data/usage/` DENTRO LA CARTELLA VIVA (misurato il 25/08: quattro shard sulla
# stessa `data/usage/`, ENOENT sul rename di un temporaneo, uno shard morto al
# boot, 253 test non eseguiti).
#
# Adesso `resolveStateDir` legge ENTRAMBE le variabili con una precedenza
# dichiarata (`scripts/lib/state/data-dir.ts`), ed e' l'unico posto del server che le
# legge: `DATA_DIR` qui sopra isola TUTTO lo stato da sola. Il ponte non serve
# piu' e il cancello che tiene in piedi l'unione e'
# `tests/unit/state-dir-single-door.test.ts`.
# Phase 30 plan 30-05: dedicated TOPICS_HOME so the test server doesn't
# compete with the dev server (which holds ~/.topics/daemon-process.lock).
export TOPICS_HOME="${TOPICS_HOME:-$DATA_DIR/.topics-home}"
# Isolate the app data root (workspace, media, sessions) from the real user:
# scripts/lib/state/data-dir.ts falls back to a folder in the real home when
# APP_DATA_DIR is unset. HOME itself is also overridden below for any other `~`-relative
# reads (e.g. utils.ts's ALLOWED_FILE_BASES, media dirs) — this is safe for
# PTY-spawned `claude`/`codex` terminal sessions specifically, since
# server/routes/terminal.ts pins THEIR env to `realHome()` (the real OS
# account home via getpwuid), not `process.env.HOME`, precisely so a sandboxed
# HOME here never leaks into those spawns (see scripts/lib/path-env.ts).
export APP_DATA_DIR="${APP_DATA_DIR:-$DATA_DIR/.app-data}"
export HOME="$DATA_DIR/.home"
# XDG INSIDE THE ISOLATED HOME (same values testServerEnv() sets, for whoever
# runs this script by hand): in XDG precedence the variable wins over HOME,
# and CI runners export both pointed at the real home — without these two
# lines an XDG-respecting provider (muse: auth.json, model-catalog) reads the
# real machine instead of the isolated stub. Measured on PR241: muse never
# registered in CI while green on a Mac, where XDG is unset.
export XDG_CONFIG_HOME="$HOME/.config"
export XDG_DATA_HOME="$HOME/.local/share"
# UNO STUB DI `claude` DENTRO LA HOME ISOLATA, e non e' un trucco per far
# passare un test: e' la conseguenza diretta della riga qui sopra.
#
# `resolveClaudeBin()` cerca la CLI sotto `$HOME` (`~/.local/bin/claude` e
# fratelli). Da quando questo script isola HOME, quel percorso e' una cartella
# vuota, quindi il risolutore torna null ANCHE su una macchina dove la CLI e'
# installata — e da quando il server DICE che un agente manca invece di aprire
# una tab vuota (il difetto segnalato il 26/08), la POST di una sessione
# claude-code risponde 502 «"claude" is not installed on this machine».
#
# Misurato: era l'unico rosso rimasto della nightly (run 33025740083, 1 su
# 1076), e capitava anche su un Mac che la CLI ce l'ha. Il test misurava
# l'AMBIENTE, non il prodotto.
#
# E LO STUB DEVE CHIUDERE IL TURNO, che e' la lezione della prima versione.
# Con `exec cat` restava muto e vivo: bastava per la PTY, ma il RUNTIME della
# chat e' `claude-code`, cioe' passa dalla stessa CLI — e una CLI che non
# risponde mai lascia `POST /api/chat` appesa per sempre. Misurato: la richiesta
# non tornava entro 25s, il server continuava a dire `state: "streaming"` e il
# composer restava su `queue`, quindi `ink-latency` aspettava 60s un'azione
# `send` che non poteva arrivare. Un turno che non finisce e' peggio di un
# agente assente: assente lo dici, appeso no.
#
# Ora emette UNA riga in stream-json e esce 0. E' il minimo che un turno chiuso
# richiede, e resta muto su tutto il resto.
#
# `-f` e non `-e`: se qualcuno ci ha gia' messo un link alla CLI vera, vince lui.
# The stub represents an authenticated coding runtime, without using real credentials.
mkdir -p "$HOME/.local/bin" "$HOME/.claude"
if [ ! -f "$HOME/.local/bin/claude" ]; then
  cat > "$HOME/.local/bin/claude" <<'STUB'
#!/usr/bin/env bash
# Stub del banco e2e. Vedi la nota in scripts/start-test-server.sh.
#
# DUE USI OPPOSTI, e vanno distinti o uno dei due e' sempre rotto:
#
#   - la CHAT (`claude-code` come RUNTIME) vuole un turno che FINISCE. Se lo
#     stub resta vivo, `POST /api/chat` non torna mai e il composer resta su
#     `queue` per sempre.
#   - la PTY di una sessione terminale vuole un processo che RESTA VIVO. Se
#     esce entro tre secondi il server la considera un lancio fallito e ne
#     CANCELLA la riga (giustamente: senno' ogni reload resusciterebbe una
#     chat che si richiude subito). Misurato: terminal-idle-park perdeva la
#     sessione a meta' file con «(non elencata)», 1 o 2 rossi a caso su 5.
#
# Si distinguono dagli argomenti, e il segno giusto e' `--print`: lo passa SOLO
# il runtime della chat, che vuole una risposta e basta. La PTY apre una
# sessione INTERATTIVA e non lo passa mai (server/routes/terminal.ts).
#
# Ci sono arrivato sbagliando due volte, e vale la pena scriverlo perche' il
# primo istinto e' proprio quello che non funziona: `--session-id` lo passano
# ENTRAMBI, e anche `--append-system-prompt` lo passano entrambi. L'ho visto
# solo stampando l'argv vero dello stub invece di dedurlo dal codice: la chat
# lancia `--print ... --append-system-prompt <istruzioni Topics> ... --session-id`.
# Un segno che c'e' in tutti e due i casi non distingue niente.
# `--version` e' una terza cosa ancora: chi sonda se la CLI esiste. Deve
# rispondere e uscire ZERO, senza entrare in nessuno dei due rami.
for arg in "$@"; do
  case "$arg" in
    --version|-v) printf 'claude 2.1.220-e2e-stub\n'; exit 0 ;;
  esac
done

interattivo=1
for arg in "$@"; do
  case "$arg" in
    --print|-p) interattivo=0 ;;
  esac
done

if [ "$interattivo" = "1" ]; then
  # Sessione di terminale: si comporta da guscio interattivo e RESTA VIVO.
  #
  # `sleep` in un ciclo e non `cat`: leggendo da una PTY, `cat` puo' tornare
  # subito (EIO, o un EOF appena il master non ha ancora scritto) e uscire
  # NON-ZERO — misurato, «exited in 382ms with code 1 — deleting (failed
  # launch)», cioe' esattamente il caso che questo ramo esiste per evitare.
  # Cosi' invece si resta finche' non ci uccidono, che e' come si comporta una
  # CLI interattiva, e si esce ZERO se qualcuno chiude con garbo.
  trap 'exit 0' TERM INT HUP
  # Ma non per sempre: se il suo file sparisce o muore chi l'ha lanciata esce,
  # o resta orfana a girare dopo la fine del giro.
  while [ -e "$0" ] && kill -0 "$PPID" 2>/dev/null; do sleep 5 & wait $!; done
fi

# Turno di chat: una riga in stream-json e via.
#
# Il drenaggio in sottofondo NON e' cosmesi: chi ci lancia scrive il prompt
# sulla nostra stdin. Se usciamo senza che nessuno tenga aperto quel capo, la
# scrittura successiva trova la pipe chiusa e prende EPIPE — che nel banco ha
# ucciso il server di test e con lui 200 prove in un colpo solo. Questo `cat`
# sopravvive a noi giusto il tempo di assorbire il prompt e muore da se' quando
# chi scrive chiude.
cat >/dev/null 2>&1 &
printf '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}\n'
printf '{"type":"result","subtype":"success","is_error":false,"result":"ok"}\n'
exit 0
STUB
  chmod +x "$HOME/.local/bin/claude"
fi
# E LO STUB VA NOMINATO, non solo messo li'. `resolveClaudeBin()` prova
# `$CLAUDE_BIN`, poi il PATH, e solo dopo `$HOME`: su un Mac che ha la CLI vera
# in `~/.local/bin` (sul PATH ereditato dalla shell) vinceva lei, e il 30/09
# `subagent-strip-survives` ha avviato due volte la `claude` vera; l'ha fermata
# solo la guardia della spec. In CI non si vedeva: li' la CLI non c'e'.
export CLAUDE_BIN="$HOME/.local/bin/claude"
# A `muse` STUB IN THE ISOLATED HOME, same pattern as `claude` above: without
# it the e2e bench never sees the muse provider (the isolated HOME has no
# launcher, no login, no model cache), and the provider picker spec for muse
# would measure the machine instead of the product.
#
# THREE SEEDS, all under the isolated HOME, all idempotent (`-f` guards, like
# the claude stub: a real file already there wins):
#   1. the stub binary: `--version` exits 0 (the diagnose probe), `exec --json`
#      prints one valid turn — open events, two text deltas, `run.terminal.*`
#      — and exits 0. Same envelope the unit fixture replays
#      (`server/providers/muse/fake-muse.fixture.ts`), fixed ids.
#   2. `auth.json` with `providers.meta.mechanism`: what `museHasStoredSession`
#      reads, so diagnose reports the session requirement present.
#   3. one model-catalog file with two VISIBLE models: what `readMuseModels`
#      reads, so the picker lists muse rows (1.3 current, 1.2 older).
mkdir -p "$HOME/.local/bin" "$HOME/.config/muse" "$HOME/.local/share/muse/model-catalog"
if [ ! -f "$HOME/.local/bin/muse" ]; then
  cat > "$HOME/.local/bin/muse" <<'STUB'
#!/usr/bin/env bash
# E2E bench stub for the Muse CLI. See scripts/start-test-server.sh.
for arg in "$@"; do
  case "$arg" in
    --version|-v) printf 'muse 1.4.3-e2e-stub\n'; exit 0 ;;
  esac
done
emit() { printf '{"schema_version":1,"id":"e2e-%s","stream":{"kind":"session","id":"e2e-sid"},"sequence":%s,"record_type":"event","durability":"durable","causation_id":"cmd-e2e","payload_type":"%s","payload_schema_version":1,"payload":%s}\n' "$1" "$1" "$2" "$3"; }
emit 1 "runtime.command.accepted" '{"kind":"command_accepted","command_id":"cmd-e2e","command_kind":"turn.submit"}'
emit 2 "session.run.linked" '{"kind":"session_run_linked","command_id":"cmd-e2e","run_stream":{"kind":"run","id":"cmd-e2e"}}'
emit 3 "run.model.configured" '{"kind":"run_model_configured","command_id":"cmd-e2e","run_stream":{"kind":"run","id":"cmd-e2e"},"model_id":"muse-spark-1.3-contributor"}'
emit 4 "run.lifecycle.started" '{"kind":"run_started","command_id":"cmd-e2e","run_stream":{"kind":"run","id":"cmd-e2e"}}'
emit 5 "run.output.delta" '{"kind":"run_output_delta","command_id":"cmd-e2e","run_stream":{"kind":"run","id":"cmd-e2e"},"text":"e2e-muse-"}'
emit 6 "run.output.delta" '{"kind":"run_output_delta","command_id":"cmd-e2e","run_stream":{"kind":"run","id":"cmd-e2e"},"text":"ok"}'
emit 7 "run.terminal.completed" '{"kind":"run_terminal","command_id":"cmd-e2e","run_stream":{"kind":"run","id":"cmd-e2e"},"terminal":"completed","text":"e2e-muse-ok","reason":null}'
exit 0
STUB
  chmod +x "$HOME/.local/bin/muse"
fi
# Named, not just placed: same lesson as CLAUDE_BIN above — on a Mac with the
# real CLI on the inherited PATH, the resolver would otherwise pick it, and a
# chat turn would spend a real meta call (or fail on missing login).
export MUSE_BIN="$HOME/.local/bin/muse"
if [ ! -f "$HOME/.config/muse/auth.json" ]; then
  printf '{"providers":{"meta":{"mechanism":"oauth-e2e-stub"}}}' > "$HOME/.config/muse/auth.json"
fi
if [ ! -f "$HOME/.local/share/muse/model-catalog/e2e-stub.json" ]; then
  cat > "$HOME/.local/share/muse/model-catalog/e2e-stub.json" <<'JSON'
{"rows": [
  {"model_id": "muse-spark-1.3-contributor", "display_label": "Muse Spark 1.3", "description": "E2E stub model", "visibility": "visible", "context_limit": 1007997, "is_default": true, "reasoning_effort_variants": [{"tier": "high"}]},
  {"model_id": "muse-spark-1.2", "display_label": "Muse Spark 1.2", "description": "E2E stub model, older generation", "visibility": "visible", "context_limit": 500000, "is_default": false, "reasoning_effort_variants": [{"tier": "high"}]},
  {"model_id": "muse-image-1", "display_label": "Muse Image", "description": "Hidden from the picker", "visibility": "hidden", "context_limit": 1000, "is_default": false, "reasoning_effort_variants": []}
]}
JSON
fi
# Dedicated PTY-bridge socket so EVERY server started via this script — the
# initial globalSetup server AND any in-test restart (terminal-session-resume)
# — is bridge-isolated. Without this, a restart that omits TOPICS_PTY_SOCKET
# falls back to the cwd-derived socket = the PRODUCTION bridge, whose live
# Claude PTYs the test reconcile then kills (knocking dev sessions dormant).
# Defaulted (`:-`) so an explicit value from globalSetup still wins.
export TOPICS_PTY_SOCKET="${TOPICS_PTY_SOCKET:-/tmp/topics-pty-bridge-e2e-${BUN_PORT}.sock}"
# Terminals outside Topics (lib/live-terminals): tmux on a test socket,
# Terminal.app off. The real tabs and tmux sessions are not the test's.
export TOPICS_TMUX_SOCKET="${TOPICS_TMUX_SOCKET:-$DATA_DIR/tmux.sock}"
export TOPICS_LIVE_TERMINAL_APP="${TOPICS_LIVE_TERMINAL_APP:-0}"
# Same isolation for the ai-bridge (stream-json broker) socket, for the same
# reason: a test server (or an in-test restart) must NEVER derive the cwd-based
# socket = the PRODUCTION ai-bridge. The broker is ON by default outside Windows
# (`USE_AI_BRIDGE` in server/providers/claude-code.ts), so every test server
# uses this socket; TOPICS_AI_BRIDGE=0 turns the broker off.
export TOPICS_AI_BRIDGE_SOCKET="${TOPICS_AI_BRIDGE_SOCKET:-/tmp/topics-ai-bridge-e2e-${BUN_PORT}.sock}"
# Arma le route di reset della suite (`/api/test/checkpoint`, `/api/test/reset`).
# Svuotano ogni tabella: esistono SOLO dove questa variabile c'è, e questo script
# è l'unico posto che la mette. Vedi server/routes/e2e.ts.
export TOPICS_E2E="${TOPICS_E2E:-1}"
# Bundle servito: la FOTOGRAFIA di public/ fatta dal globalSetup, non la cartella
# viva del repo — che `vite build --watch` svuota e riscrive mentre i test
# girano, facendo cadere test a caso con la pagina inesistente. Arriva
# dall'ambiente (testServerEnv); vuoto = comportamento storico (public/ del repo),
# che è quello giusto per chi lancia questo script a mano.
export TOPICS_PUBLIC_DIR="${TOPICS_PUBLIC_DIR:-}"
# Ensure data + topics-home + isolated app data/home directories exist
mkdir -p "$DATA_DIR" "$TOPICS_HOME" "$APP_DATA_DIR" "$HOME"

cd "$REPO_ROOT"
# @covers E2E-ISO-03
# Loopback only. The server's own default is `::`, every interface, which is
# right for the real one (the phone reaches it) and wrong for a trial with the
# reset routes armed. A test name of its own and not `SERVER_HOST`: a preview is
# started by the live server and would inherit that one's.
export SERVER_HOST="${TOPICS_TEST_SERVER_HOST:-127.0.0.1}"
# @covers E2E-ISO-02
# A test server must not outlive its run. A run cut halfway (killed, crashed,
# session closed) left servers alive for days, 16.7 GB in all. The server ends
# itself when whoever started it is gone, or after a fixed lifetime (the two
# arguments below, server-rs/src/trial_end.rs). `exec` keeps this PID, and a
# detached watcher does the same for a server program older than those arguments
# (a preview may run one). The owner is the caller of this script; a caller that
# restarts the server from a shorter-lived process names the real one, and 0
# means none (the lifetime alone). It leaves as soon as the server does, so no
# sleeper stays behind. The command line is checked before the kill, so a reused
# PID is safe. MAX_AGE 0 turns the lifetime off; the default is far above any
# single e2e run.
OWNER_PID="${TOPICS_TEST_SERVER_OWNER_PID:-$PPID}"
MAX_AGE_SEC="${TOPICS_TEST_SERVER_MAX_AGE_SEC:-10800}"
SERVER_PID=$$
is_server() { ps -p "$SERVER_PID" -o command= 2>/dev/null | grep -q "start-test-server"; }
owner_gone() {
  [ "$OWNER_PID" -gt 1 ] 2>/dev/null || return 1
  kill -0 "$OWNER_PID" 2>/dev/null || return 0
  # Dead and not yet collected by its own parent: `kill -0` still says yes.
  case "$(ps -o stat= -p "$OWNER_PID" 2>/dev/null)" in Z*) return 0 ;; esac
  return 1
}
( trap '' HUP
  born=$SECONDS
  while is_server; do
    if owner_gone || { [ "$MAX_AGE_SEC" -gt 0 ] 2>/dev/null && [ $((SECONDS - born)) -ge "$MAX_AGE_SEC" ]; }; then
      kill -TERM "$SERVER_PID" 2>/dev/null
      for _ in 1 2 3 4 5 6 7 8 9 10; do is_server || exit 0; sleep 1; done
      kill -KILL "$SERVER_PID" 2>/dev/null
      # No exit here: a refused signal (the guard of a Topics chat) leaves the
      # server up, and the loop ends only with it.
    fi
    sleep 1
  done ) </dev/null >/dev/null 2>&1 &
# The first argument is a name tag, and the server ignores it: after `exec` this
# script's name is gone from the process, and the tests' port guard
# (tests/e2e/helpers/port-guard.ts) kills a listener only if it is a test server.
exec env TOPICS_RUST_SOLO=1 TOPICS_FRONT_ROOT="$REPO_ROOT" "$SERVER_BIN" --started-by=start-test-server \
  --exit-with="$OWNER_PID" --exit-after="$MAX_AGE_SEC"
