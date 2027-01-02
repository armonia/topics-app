#!/bin/bash
# Immutable releases of the Topics server: every release is one SHA built into its own
# read-only folder, and production runs the folder a `current` link points at.
#
#   release.sh build <rev>     materialise <rev> in $RELEASES/<sha>, install, build the client,
#                              pass the reload gate and a boot smoke, mark it ready
#   release.sh switch <sha>    point `current` at a ready release (atomic rename) and ask the
#                              server to restart when idle. Prints `live <sha>` when the server is
#                              on it within RELEASE_BOOT_S, `pending <sha>` when the restart is
#                              still waiting for the agents: both exit 0, `current` stays on <sha>.
#                              The health check runs on the real restart (release-boot-check.sh,
#                              started by start-prod.sh): a release that does not answer healthz
#                              there goes back to the previous one.
#   release.sh deploy <rev>    build + switch + prune
#   release.sh rollback        switch to `previous`
#   release.sh prune [N]       keep current, previous, every release a live process runs from,
#                              and the newest N other ready releases (default 2)
#   release.sh status          current, previous and the ready releases
#   release.sh adopt [rev]     first switch of production to release mode (default origin/main)
#   release.sh leave           back to running the checkout (its public/ is refreshed first)
#   release.sh smoke <dir>     only the boot smoke, on a tree that has its public/ built
#
# Why (10/12): production ran from the live git checkout that agents and scripts also touch.
# A branch moved by a native turn, an unignored cache, a stray file: four refused releases in
# one night ("checkout sporco") and once a server on unmerged code. Here the checkout is only
# the git source: a release never reads its working tree, so whatever is dirty there cannot
# block or leak into production. Same shape as Capistrano releases/current.
#
# State never lives in a release. The state root (TOPICS_STATE_ROOT, today the old checkout,
# where data/, ai-bridge/, certs, .env... already are) is linked in for every top-level entry
# git does not track, exactly like scripts/live-checkout-fallback.sh, and the server is told
# the root explicitly (start-prod.sh). Deleting a release deletes code only.
#
# With the Rust server on (~/.topics/server-engine says rust) a release also needs the program
# built from its own sources (server-program.ts): until CI has a green one, `current` stays
# where it is, the log says what is awaited, and the next round tries again.
#
# Exit: 0 ok · 2 usage/unknown rev · 3 build failed (`current` untouched) · 4 not ready
#       · 5 the Rust program of the release is not there yet (`current` untouched)
#       · 9 the server came back on another release (the boot check rolled the new one back)
# A restart that is still waiting for the agents is NOT a failure: exit 0, `pending`.
# The whole body is one { ... } block: bash parses it before running, so replacing this file
# while a deploy runs cannot shift the bytes it still has to read (see topics-pr-in-produzione).
{
set -uo pipefail

REPO="${TOPICS_RELEASE_REPO:-$HOME/Projects/Topics/topics-app}"
RELEASES="${TOPICS_RELEASES_DIR:-$HOME/.topics/releases}"
STATE="${TOPICS_STATE_ROOT:-$REPO}"
URL="${TOPICS_RELEASE_URL:-https://127.0.0.1:3333}"
DAEMON_STATE="${TOPICS_RELEASE_DAEMON_STATE:-$HOME/.topics/daemon-state.json}"
BOOT_S="${RELEASE_BOOT_S:-180}"
LOG="${RELEASE_LOG:-$HOME/.topics/logs/release.log}"
BUNDLE_CACHE="${TOPICS_BUNDLE_CACHE:-$HOME/.topics/bundle-cache}"
# Built here, never linked from the state root.
SKIP_LINK=" .git node_modules public client .bundle .release-ok "

mkdir -p "$RELEASES" "$(dirname "$LOG")"
say() { echo "[$(date '+%d/%m %H:%M:%S')] release: $*" | tee -a "$LOG" >&2; }
die() { local c=$1; shift; say "$*"; exit "$c"; }

resolve_sha() {
  local rev=$1
  git -C "$REPO" rev-parse -q --verify "$rev^{commit}" >/dev/null 2>&1 || git -C "$REPO" fetch -q origin >/dev/null 2>&1
  git -C "$REPO" rev-parse -q --verify "$rev^{commit}" 2>/dev/null
}
ready() { [ -f "$RELEASES/$1/.release-ok" ]; }
link_target() { [ -L "$RELEASES/$1" ] && basename "$(readlink "$RELEASES/$1")"; }

# Atomic: a new link under a temp name, then rename(2) over the old one. A reader sees the old
# release or the new one, never a missing link.
# `mv -h` (BSD/macOS) and `mv -T` (GNU/Linux CI) both rename the link itself instead of moving
# into the directory it points to; each one rejects the other's flag.
point() { # point <name> <sha>
  ln -sfn "$RELEASES/$2" "$RELEASES/.$1.tmp" || return 1
  mv -fh "$RELEASES/.$1.tmp" "$RELEASES/$1" 2>/dev/null || mv -fT "$RELEASES/.$1.tmp" "$RELEASES/$1"
}

remove_release() {
  local d="$RELEASES/$1"
  [ -e "$d" ] || return 0
  chmod -R u+w "$d" 2>/dev/null
  git -C "$REPO" worktree remove --force "$d" >/dev/null 2>&1 || rm -rf "$d"
  git -C "$REPO" worktree prune >/dev/null 2>&1
}

cmd_build() {
  local sha d t0 bun node out rel
  sha=$(resolve_sha "${1:?usage: release.sh build <rev>}") || die 2 "rev sconosciuta: $1"
  d="$RELEASES/$sha"
  if ready "$sha"; then say "${sha:0:10} gia' pronta"; echo "$sha"; return 0; fi
  t0=$SECONDS
  remove_release "$sha"   # a half-built one from a failed round
  # Fail-fast trap for this function only: an unfinished folder never gets the ready mark,
  # and is removed so the next round starts clean.
  fail() { say "BUILD ROTTA ${sha:0:10}: $* (current resta $(link_target current))"; remove_release "$sha"; exit 3; }
  git -C "$REPO" worktree add -q --detach "$d" "$sha" >/dev/null 2>&1 || fail "worktree non creata"
  bun=$("$d/scripts/pinned-bun.sh" 2>/dev/null || command -v bun)
  # vite runs on the node it finds first in PATH: pick one that fits engines.node, never the
  # caller's (launchd put a Node 18 first and broke bf2346420f mid-build).
  node=$(BUN="$bun" bash "$d/scripts/build-node.sh" "$d") || fail "$node"
  export PATH="$(dirname "$node"):$(dirname "$bun"):$PATH"
  say "node $("$node" --version) da $node"
  say "build ${sha:0:10} in $d"

  # The program before anything long: until CI has built it there is nothing to boot.
  local program=""
  if git -C "$REPO" cat-file -e "$sha:server-rs" 2>/dev/null; then
    program=$(server_program ensure "$REPO" "$sha") || {
      say "WAITING, ${sha:0:10} not built (current stays on $(link_target current)): $program"
      remove_release "$sha"
      exit 5
    }
  fi

  # Dependencies: Bun's global cache makes a frozen install a few seconds of clonefile.
  ( cd "$d" && "$bun" install --frozen-lockfile ) >>"$LOG" 2>&1 || fail "bun install (root)"
  ( cd "$d/client" && "$bun" install --frozen-lockfile ) >>"$LOG" 2>&1 || fail "bun install (client)"

  # The reload gate first (seconds), so a broken server fails before the client build: the
  # module graph resolves and pending migrations apply on a copy of the DB.
  local g
  g=$(DATA_DIR="$STATE/data" BUN="$bun" bash "$d/scripts/server-reload-gate.sh" "$d" 2>&1) || fail "cancello: $g"

  # Client bundle, one build per TREE: a merge commit whose tree is the PR head's (the common
  # case, see topics-pr-in-produzione) reuses the bundle built for the head during its CI.
  local key; key="tree-$(git -C "$REPO" rev-parse "$sha^{tree}")"
  if [ -f "$BUNDLE_CACHE/$key/index.html" ]; then
    out="$BUNDLE_CACHE/$key"; say "bundle di ${sha:0:10} dalla cache ($key)"
  else
    # The build of Topics itself waits its turn like any heavy command of the machine (fails open).
    local lease; lease=$(TOPICS_HEAVY_MAX_WAIT_MS=1800000 "$bun" "$d/scripts/heavy-slot.ts" acquire "release build" --pid $$ 2>>"$LOG") || lease=""
    ( cd "$d/client" && "$bun" x tsc -b && "$bun" x vite build --outDir ../.bundle --emptyOutDir ) >>"$LOG" 2>&1 \
      || fail "build del client"
    [ -z "$lease" ] || "$bun" "$d/scripts/heavy-slot.ts" release "$lease" >>"$LOG" 2>&1 || true
    out="$d/.bundle"
  fi
  # The previous release's public/ goes first, so the chunks the open windows still load
  # survive the switch (publishBundle keeps their generations, as on the live public/).
  local prev; prev=$(link_target current)
  if [ -n "$prev" ] && [ -d "$RELEASES/$prev/public/assets" ]; then
    cp -cRn "$RELEASES/$prev/public/." "$d/public/" 2>/dev/null || cp -Rn "$RELEASES/$prev/public/." "$d/public/"
    chmod -R u+w "$d/public"
  elif [ -d "$STATE/public/assets" ]; then
    cp -cRn "$STATE/public/." "$d/public/" 2>/dev/null || cp -Rn "$STATE/public/." "$d/public/"
    chmod -R u+w "$d/public"
  fi
  ( cd "$d" && "$bun" -e 'import {publishBundle} from "./scripts/build-client-publish.ts"; const r=publishBundle(process.argv[1],process.argv[2]); console.log(JSON.stringify(r)); process.exit(r.broken?1:0)' "$out" "$d/public" ) >>"$LOG" 2>&1 \
    || fail "bundle incompleto (publishBundle)"
  if [ "$out" = "$d/.bundle" ]; then
    mkdir -p "$BUNDLE_CACHE" && rm -rf "$BUNDLE_CACHE/$key.tmp" && cp -cR "$out" "$BUNDLE_CACHE/$key.tmp" 2>/dev/null \
      && rm -rf "$BUNDLE_CACHE/$key" && mv "$BUNDLE_CACHE/$key.tmp" "$BUNDLE_CACHE/$key"
    # Bounded like the release folders: the newest 6 trees.
    ls -1td "$BUNDLE_CACHE"/tree-* 2>/dev/null | tail -n +7 | while read -r old; do rm -rf "$old"; done
    rm -rf "$d/.bundle"
  fi

  # Native artefacts git does not track (cargo builds): copied, so a rebuild in the checkout
  # never changes a release that is running.
  # The native addon is not here: `bun install` builds it from this tree (release/native-addon.ts).
  for rel in desktop-tauri/src-tauri/binaries desktop-tauri/webrtc-bridge/target/release/webrtc-bridge; do
    [ -e "$STATE/$rel" ] && [ ! -e "$d/$rel" ] && mkdir -p "$(dirname "$d/$rel")" && cp -cR "$STATE/$rel" "$d/$rel"
  done

  # Boot smoke: the release's own isolated test server must come up and serve its bundle.
  if [ "${RELEASE_SMOKE:-1}" = 1 ]; then
    TOPICS_TEST_SERVER_BIN="$program" smoke "$d" "$bun" || fail "smoke: il server della release non parte o non serve il bundle"
  fi

  # State, linked after the smoke so the smoke never sees it: every top-level entry of the
  # state root that this tree does not have.
  while IFS= read -r rel; do
    case "$SKIP_LINK" in *" $rel "*) continue;; esac
    [ -e "$d/$rel" ] || [ -L "$d/$rel" ] || ln -s "$STATE/$rel" "$d/$rel"
  done < <(ls -A "$STATE")

  # Read-only code. node_modules stays writable (Bun keeps caches there).
  find "$d" -path "$d/node_modules" -prune -o -path "$d/client/node_modules" -prune -o \
    ! -type l -print0 2>/dev/null | xargs -0 chmod a-w 2>/dev/null
  chmod u+w "$d"   # the ready mark, written last
  printf '{"sha":"%s","builtAt":"%s","seconds":%d}\n' "$sha" "$(date -u +%FT%TZ)" $((SECONDS - t0)) >"$d/.release-ok"
  chmod a-w "$d/.release-ok" "$d"
  say "pronta ${sha:0:10} in $((SECONDS - t0))s"
  echo "$sha"
}

smoke() { # smoke <dir> <bun>
  local d=$1 bun=$2 port tmp pid ok=0 entry
  port=$(( 20000 + RANDOM % 20000 ))
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/release-smoke.XXXXXX")
  entry=$(/usr/bin/grep -o '/assets/index-[^"]*\.js' "$d/public/index.html" | head -1)
  # The deploy runs as a child of the production server and inherits its environment: its
  # fixed listeners (tunnel, plaintext tunnel, model and external proxy) and its outside
  # connections (relay, primary lease, replica). On 18/12 the smoke died on "Is port 3434 in
  # use?". Dropped here and not in start-test-server.sh, because the e2e harness sets
  # TOPICS_TUNNEL_PORT on purpose there; TOPICS_QUIET=1 keeps every other outside start off.
  # The bridge sockets (and the logs named after them) go in $tmp, removed below, not in /tmp.
  ( cd "$tmp" && env -u TOPICS_TUNNEL_PORT -u TOPICS_TUNNEL_HTTP_PORT -u TOPICS_MODEL_PROXY_PORT \
      -u TOPICS_EXTERNAL_PROXY_PORT -u TOPICS_RELAY_URL -u TOPICS_SECRETS_DIR TOPICS_QUIET=1 \
      TOPICS_PTY_SOCKET="$tmp/pty.sock" TOPICS_AI_BRIDGE_SOCKET="$tmp/ai.sock" \
      BUN_PORT=$port DATA_DIR="$tmp/data" TOPICS_PUBLIC_DIR="$d/public" NO_TLS=1 \
      PATH="$(dirname "$bun"):$PATH" bash "$d/scripts/start-test-server.sh" ) >"$tmp/smoke.log" 2>&1 &
  pid=$!
  for _ in $(seq 1 "${RELEASE_SMOKE_S:-90}"); do
    if curl -sk -m3 "http://127.0.0.1:$port/" 2>/dev/null | /usr/bin/grep -q "$entry" \
       || curl -sk -m3 "https://127.0.0.1:$port/" 2>/dev/null | /usr/bin/grep -q "$entry"; then ok=1; break; fi
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  [ "$ok" = 1 ] || tail -20 "$tmp/smoke.log" >>"$LOG"
  pkill -TERM -P "$pid" 2>/dev/null; kill -TERM "$pid" 2>/dev/null
  for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  pkill -KILL -P "$pid" 2>/dev/null; kill -KILL "$pid" 2>/dev/null
  # The dying server may still write its home for a moment: retry instead of leaving it.
  for _ in 1 2 3 4 5; do rm -rf "$tmp" 2>/dev/null && break; sleep 1; done
  [ "$ok" = 1 ]
}

tok() { jq -r .token "$DAEMON_STATE" 2>/dev/null; }
hz() { curl -sk -m10 -H "Authorization: Bearer $(tok)" "$URL/__daemon/healthz" 2>/dev/null | jq -r ".$1 // empty" 2>/dev/null; }

# Ask the running server to restart (it waits for what it cannot re-adopt), then wait for a
# new process that booted on <sha>.
RESTART_OLD=""
restart_on() { # restart_on <sha>
  local sha=$1 old resp t0 np nc
  old=$(hz pid); RESTART_OLD=$old
  t0=$SECONDS
  if [ -n "$old" ]; then
    for _ in 1 2 3 4 5 6; do
      resp=$(curl -sk -m45 -X POST -H "Authorization: Bearer $(tok)" -o /dev/null -w '%{http_code}' "$URL/__daemon/restart-when-idle" 2>/dev/null)
      [ "$resp" = 202 ] && break
      kill -0 "$old" 2>/dev/null || break
      sleep 5
    done
  fi
  while [ $((SECONDS - t0)) -lt "$BOOT_S" ]; do
    np=$(hz pid); nc=$(hz commit)
    if [ -n "$np" ] && [ "$np" != "$old" ] && [ "$nc" = "$sha" ]; then
      say "server $old -> $np su ${sha:0:10} in $((SECONDS - t0))s"; return 0
    fi
    sleep 1
  done
  return 1
}

# The desktop shell serves the window from the checkout's public/, not from the release
# (release-mirror-public.sh says why): it gets the release's bundle once the server runs it.
# Here as well as in the boot check because the boot check runs from the SUPERVISOR's
# release, which only changes when the supervisor restarts: a switch must not wait for that.
# Waits for the server on <sha> up to RELEASE_MIRROR_WAIT_S (45 min, longer than the 25 of a
# restart-when-idle), and gives up when `current` moves on: that release mirrors its own.
mirror_when_live() { # mirror_when_live <sha>
  local sha=$1 t0=$SECONDS
  while [ $((SECONDS - t0)) -lt "${RELEASE_MIRROR_WAIT_S:-2700}" ]; do
    [ "$(link_target current)" = "$sha" ] || return 0
    if [ "$(hz commit)" = "$sha" ]; then
      /bin/bash "$(dirname "$0")/release-mirror-public.sh" "$RELEASES/$sha/public" "$STATE/public" \
        && say "public/ del checkout dal bundle di ${sha:0:10}" \
        || say "ATTENZIONE: public/ del checkout non aggiornato da ${sha:0:10}: le finestre restano sul bundle di prima"
      return 0
    fi
    sleep 5
  done
  say "ATTENZIONE: dopo ${RELEASE_MIRROR_WAIT_S:-2700}s il server non gira ${sha:0:10}: public/ del checkout non aggiornato"
}

# A release whose migrations index a large table builds it during boot: with the database
# cold that alone passed the boot window. Another process reads it first, while the old server
# still serves (release-warm-indexes.ts). Never a reason to stop a release.
warm_indexes() { # warm_indexes <sha>
  local d=$RELEASES/$1 bun out
  [ -f "$d/scripts/release-warm-indexes.ts" ] || return 0
  bun=$("$d/scripts/pinned-bun.sh" 2>/dev/null) || bun=$(command -v bun)
  if out=$(nice -n 10 "$bun" "$d/scripts/release-warm-indexes.ts" "$d" "$STATE/data/topics.db" 2>&1); then
    [ -z "$out" ] || say "$out"
  else
    say "lettura del database prima dell'indice non riuscita, il rilascio prosegue: $(tail -1 <<<"$out")"
  fi
}

# A release with the sources of the server needs the program built from them.
has_server() { [ -d "$RELEASES/$1/server-rs" ]; }
server_program() { # server_program <command> <args...>
  local bun; bun=$("$(dirname "$0")/pinned-bun.sh" 2>/dev/null || command -v bun)
  "$bun" "$(dirname "$0")/server-program.ts" "$@"
}

cmd_switch() {
  local sha cur
  sha=$(resolve_sha "${1:?usage: release.sh switch <sha>}") || die 2 "rev sconosciuta: $1"
  ready "$sha" || die 4 "${sha:0:10} non e' una release pronta: prima release.sh build"
  cur=$(link_target current)
  if has_server "$sha"; then
    local program
    program=$(server_program ensure "$REPO" "$sha") || {
      say "WAITING, ${sha:0:10} not switched on (current stays on ${cur:0:10}): $program"
      # The rounds that wait build a folder each: they are pruned like the others.
      cmd_prune; exit 5
    }
    say "Rust program of ${sha:0:10}: $program"
    # A program the supervisor gave up on (server-way-back.ts) is not switched on again: it
    # would be left at its first start, and `current` would not say what runs.
    # `bun run server:retry` forgets it.
    if [ "$cur" != "$sha" ] && grep -q "^$(basename "$(dirname "$program")") " "${TOPICS_HOME:-$HOME/.topics}/server-engine-rejected" 2>/dev/null; then
      say "REFUSED, ${sha:0:10} has a server program that failed (current stays on ${cur:0:10}): bun run server:retry to try it again"
      exit 5
    fi
  fi
  if [ "$cur" != "$sha" ]; then
    [ -n "$cur" ] && point previous "$cur"
    point current "$sha"
  fi
  say "current -> ${sha:0:10} (era ${cur:0:10})"
  [ "${RELEASE_NO_RESTART:-0}" = 1 ] && return 0
  # Here and not where `current` moves: an older release.sh may have moved it already, and
  # that release still has to boot.
  warm_indexes "$sha"
  if restart_on "$sha"; then
    echo "$sha" >"$RELEASES/.healthy.tmp" && mv -f "$RELEASES/.healthy.tmp" "$RELEASES/.healthy"
    mirror_when_live "$sha"
    echo "live $sha"; return 0
  fi
  # No server on <sha> yet. A new process on another commit means the boot check already put
  # the previous release back (it logged why): that is the only failure. Anything else (the
  # old server still serving because agents are at work, or no server answering yet) is a
  # restart still to come, and `current` stays on <sha>: rolling back here would throw away a
  # good release only because the agents were busy (restart-when-idle waits up to 25 min).
  local np nc; np=$(hz pid); nc=$(hz commit)
  if [ -n "$np" ] && [ "$np" != "$RESTART_OLD" ] && [ -n "$nc" ] && [ "$nc" != "$sha" ]; then
    die 9 "il server $np e' ripartito su ${nc:0:10}, non su ${sha:0:10}: il controllo al riavvio l'ha rimesso sulla release di prima (guarda $LOG)"
  fi
  say "IN ATTESA DI RIAVVIO: current su ${sha:0:10}, il server ${np:-?} gira ancora ${nc:0:10} e riparte su ${sha:0:10} appena gli agenti sono fermi (controllo di salute al riavvio)"
  # Detached: the deploy that called the switch does not wait for the agents, the copy does.
  ( mirror_when_live "$sha" </dev/null >/dev/null 2>&1 & )
  echo "pending $sha"
}

cmd_rollback() {
  local prev; prev=$(link_target previous)
  [ -n "$prev" ] && ready "$prev" || die 4 "nessuna release precedente pronta"
  say "rollback a ${prev:0:10}"
  cmd_switch "$prev"
}

# A release a live process runs from (a server, or the supervisor started from it): its path
# is on the command line (start-prod.sh runs `bun run <release>/server.ts` and re-executes
# itself from <release>/scripts/start-prod.sh).
# (Captured first: with pipefail, grep -q closing the pipe early would fail the whole test.)
# An orphaned node-pty spawn-helper (ppid 1) is a leftover, not a live user of the release.
in_use() { local p; p=$(ps -axww -o ppid=,command= 2>/dev/null | awk '$1 == 1 && /spawn-helper/ { next } { print }'); /usr/bin/grep -qF "$RELEASES/$1/" <<<"$p"; }

cmd_prune() {
  local keep=${1:-${RELEASE_KEEP:-2}} cur prev n=0 s
  cur=$(link_target current); prev=$(link_target previous)
  # Newest ready first; unfinished folders older than an hour are leftovers of a killed build.
  for s in $(ls -1t "$RELEASES" 2>/dev/null); do
    [ -d "$RELEASES/$s" ] && [ ! -L "$RELEASES/$s" ] || continue
    [ "$s" = "$cur" ] || [ "$s" = "$prev" ] && continue
    in_use "$s" && { say "tengo ${s:0:10}: un processo vivo gira da li'"; continue; }
    # The way back of the server starts on the folder its program was healthy on.
    grep -qF "$RELEASES/$s" "${TOPICS_HOME:-$HOME/.topics}/server-engine-healthy" 2>/dev/null && continue
    if ready "$s"; then
      n=$((n + 1)); [ "$n" -le "$keep" ] && continue
    elif [ -z "$(find "$RELEASES/$s" -maxdepth 0 -mmin +60 2>/dev/null)" ]; then
      continue
    fi
    remove_release "$s" && say "tolta ${s:0:10}"
  done
  if [ -d "$RELEASES/$cur/server-rs" ]; then server_program prune "$REPO" "$RELEASES" >>"$LOG" 2>&1; fi
  return 0
}

# The first switch of a machine to release mode. The supervisor that is running parsed its
# loop before release mode existed, so it is restarted once (SIGTERM: its cleanup stops the
# server gracefully, the detached broker keeps the turns, launchd relaunches start-prod.sh
# from the checkout, which now asks release-run-dir.sh). After that every switch is a plain
# server restart.
SUPERVISOR="${TOPICS_RELEASE_SUPERVISOR:-launchctl kill TERM gui/$(id -u)/com.armonia.topics-server}"
cmd_adopt() {
  local sha
  /usr/bin/grep -q release-run-dir "$STATE/scripts/start-prod.sh" 2>/dev/null \
    || die 2 "$STATE/scripts/start-prod.sh non conosce le release: prima porta il checkout su un main che le contiene"
  sha=$(cmd_build "${1:-origin/main}") || exit $?
  RELEASE_NO_RESTART=1 cmd_switch "$sha"
  say "riavvio il supervisore: $SUPERVISOR"
  local old; old=$(hz pid)
  $SUPERVISOR || die 9 "supervisore non riavviato: rimetti com'era con release.sh leave"
  local t0=$SECONDS
  while [ $((SECONDS - t0)) -lt "$BOOT_S" ]; do
    [ "$(hz commit)" = "$sha" ] && [ "$(hz pid)" != "$old" ] && { say "produzione in modalita' release su ${sha:0:10} in $((SECONDS - t0))s"; return 0; }
    sleep 1
  done
  say "ATTENZIONE: dopo ${BOOT_S}s il server non dice ${sha:0:10}: release.sh leave per tornare al checkout"
  exit 9
}

# The way back to the checkout: the link goes away (kept as current.off) and the server
# restarts; start-prod.sh then runs the checkout as before.
# The checkout's public/ is what the server serves again after leave, and in release mode
# nobody refreshed it (a land skips that rebuild, tasks-land.ts). So it gets the bundle of
# the release that was running when the checkout is on that commit (new chunks added, the old
# ones kept for open windows, index.html last), else a build from the checkout.
refresh_checkout_public() {
  local cur head f bun node
  cur=$(link_target current); head=$(git -C "$REPO" rev-parse HEAD 2>/dev/null)
  if [ -n "$cur" ] && [ "$cur" = "$head" ] && [ -f "$RELEASES/$cur/public/index.html" ]; then
    /bin/bash "$(dirname "$0")/release-mirror-public.sh" "$RELEASES/$cur/public" "$STATE/public" || return 1
    say "public/ del checkout dal bundle di ${cur:0:10}"
    return 0
  fi
  bun=$("$REPO/scripts/pinned-bun.sh" 2>/dev/null || command -v bun)
  node=$(BUN="$bun" bash "$REPO/scripts/build-node.sh" "$REPO") || { say "$node"; return 1; }
  say "public/ del checkout ricostruito da ${head:0:10} (la release ${cur:0:10} e' un altro commit)"
  ( export PATH="$(dirname "$node"):$(dirname "$bun"):$PATH"; cd "$REPO/client" && "$bun" install --frozen-lockfile && "$bun" run build ) >>"$LOG" 2>&1
}

cmd_leave() {
  refresh_checkout_public || die 3 "public/ del checkout non aggiornato: resto in modalita' release (guarda $LOG)"
  [ -L "$RELEASES/current" ] && { mv -fh "$RELEASES/current" "$RELEASES/current.off" 2>/dev/null || mv -fT "$RELEASES/current" "$RELEASES/current.off"; }
  say "modalita' release spenta (current.off): il server riparte dal checkout"
  local old; old=$(hz pid)
  curl -sk -m45 -X POST -H "Authorization: Bearer $(tok)" -o /dev/null "$URL/__daemon/restart-when-idle" 2>/dev/null
  local t0=$SECONDS
  while [ $((SECONDS - t0)) -lt "$BOOT_S" ]; do
    local np; np=$(hz pid)
    [ -n "$np" ] && [ "$np" != "$old" ] && { say "server $old -> $np dal checkout in $((SECONDS - t0))s"; return 0; }
    sleep 1
  done
  say "IN ATTESA DI RIAVVIO: il server riparte dal checkout appena gli agenti sono fermi"
}

cmd_status() {
  echo "current:  $(link_target current)"
  echo "previous: $(link_target previous)"
  local s; for s in $(ls -1t "$RELEASES" 2>/dev/null); do
    [ -L "$RELEASES/$s" ] && continue
    ready "$s" && echo "ready     $s $(cat "$RELEASES/$s/.release-ok")" || echo "partial   $s"
  done
}

# One build or switch at a time: two lands a minute apart must not race on `current`. The
# lock is a directory (mkdir is atomic); a holder that died leaves its pid, and is replaced.
LOCK="$RELEASES/.lock"
lock() {
  local t0=$SECONDS
  until mkdir "$LOCK" 2>/dev/null; do
    kill -0 "$(cat "$LOCK/pid" 2>/dev/null || echo 0)" 2>/dev/null || { rm -rf "$LOCK"; continue; }
    [ $((SECONDS - t0)) -gt "${RELEASE_LOCK_S:-1800}" ] && die 2 "un altro rilascio tiene il lucchetto da ${RELEASE_LOCK_S:-1800}s"
    sleep 2
  done
  echo $$ >"$LOCK/pid"
  trap 'rm -rf "$LOCK"' EXIT
}

case "${1:-}" in
  build|switch|deploy|rollback|prune|adopt|leave) lock;;
esac
case "${1:-}" in
  build) cmd_build "${2:-}";;
  switch) cmd_switch "${2:-}" && cmd_prune;;
  deploy) sha=$(cmd_build "${2:-}") || exit $?; cmd_switch "$sha" && cmd_prune;;
  rollback) cmd_rollback;;
  prune) cmd_prune "${2:-}";;
  status) cmd_status;;
  adopt) cmd_adopt "${2:-}";;
  leave) cmd_leave;;
  smoke) [ -d "${2:-}" ] || die 2 "smoke: cartella mancante"
         smoke "$2" "$("$2/scripts/pinned-bun.sh" 2>/dev/null || command -v bun)";;
  *) sed -n '2,21p' "$0"; exit 2;;
esac
}; exit
