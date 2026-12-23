#!/bin/bash
# node-disk-guard: guardiano del disco di topics-permanent-node (timer node-disk-guard.timer, ogni 15 minuti).
# 06/12: disco al 98% (8 GB liberi su 301). Il bacino era offload: 188 copie private <repo>_r<pid> da ~1 GB che
# nessuno toglieva (cura alla fonte in ~/bin/offload-hetzner del Mac: la copia privata si toglie a fine giro).
# Qui la rete per tutti i bacini del nodo, misurati uno per uno:
#   sempre      copie offload private ferme da 3 ore, copie condivise e anteprime devremote ferme da 7 giorni,
#               cestino offload oltre 2 giorni, _work/_temp dei runner fermi, browser Playwright non piu' l'ultimo,
#               target cargo fermi da 24 ore (o oltre 10 GB), cartelle /tmp dei test di topics-app ferme da 1 giorno, /tmp privati dei runner fermi da 6 ore
#   sotto THRESHOLD% libero (25), fino a TARGET% (40), in ordine dal meno costoso da rifare:
#               copie offload e anteprime ferme da 1 giorno, stack e2e /var/tmp fermi da 1 giorno, target cargo fermi da 3 ore,
#               cache dei runner fermi (bun, npm, pnpm, next), node_modules dei worktree Topics fermi da 7 giorni, checkout _work dei runner fermi
# "Fermo" = nessun processo con cwd o eseguibile li' dentro, e per le cache nessun processo dell'utente proprietario.
# Mai toccati: dati del nodo Topics (~topics/.topics fuori dai node_modules dei worktree e dalla cache cargo condivisa,
# primary-precopy), /root, sistema.
# Scrive lo stato in $STATE (lo legge il maintainer del Mac via ssh) ed esce 1 se dopo la pulizia resta sotto THRESHOLD:
# quello e' il rosso, il guardiano da solo non basta.
# Prove: NODE_DISK_FREE_PCT finge la percentuale libera, NODE_DISK_DRY=1 elenca senza cancellare,
# NODE_DISK_STATE sposta lo stato. Ricetta: deploy/permanent-node/install-node-disk-guard.sh.
set -u
THRESHOLD=${NODE_DISK_SOGLIA:-25}
TARGET=${NODE_DISK_OBIETTIVO:-40}
STATE=${NODE_DISK_STATE:-/var/lib/node-disk-guard/state.json}
DRY=${NODE_DISK_DRY:-}
OFF=${NODE_DISK_OFFLOAD:-/srv/offload}
CARGO_SHARED=${NODE_DISK_CARGO_SHARED:-/home/topics/.topics/worktrees/_cache/cargo}
TMP_ROOT=${NODE_DISK_TMP:-/tmp}
SRV=${NODE_DISK_SRV:-/srv}
TOPICS_HOME=${NODE_DISK_TOPICS_HOME:-/home/topics}
mkdir -p "$(dirname "$STATE")"
log() { echo "$*"; }

free_pct() {
  [ -n "${NODE_DISK_FREE_PCT:-}" ] && { echo "$NODE_DISK_FREE_PCT"; return; }
  df -B1M --output=avail,size / | awk 'NR==2{printf "%d", $1*100/$2}'
}
free_gb() { df -BG --output=avail / | awk 'NR==2{print $1+0}'; }

# cartelle con un processo vivo dentro (cwd o eseguibile): mai toccate
BUSY=$(for p in /proc/[0-9]*; do readlink "$p/cwd"; readlink "$p/exe"; done 2>/dev/null | sort -u)
busy() { printf '%s\n' "$BUSY" | grep -qF -- "$1/" || printf '%s\n' "$BUSY" | grep -qxF -- "$1"; }
FREED=0; declare -A BASIN
drop() {  # bacino cartella
  local b=$1 d=$2 mb
  [ -e "$d" ] || return 0
  busy "$d" && return 0
  mb=$(du -xsm "$d" 2>/dev/null | cut -f1); mb=${mb:-0}
  BASIN[$b]=$(( ${BASIN[$b]:-0} + mb )); FREED=$((FREED + mb))
  if [ -n "$DRY" ]; then log "toglierei $b ${mb}M $d"; else log "tolgo $b ${mb}M $d"; rm -rf --one-file-system "$d"; fi
}
idle_min() { [ -z "$(find "$1" -maxdepth "${3:-0}" -mmin -"$2" -print -quit 2>/dev/null)" ]; }
# utente fermo: nessun suo processo oltre al Listener del runner (che vive sempre e non tocca le cache)
user_idle() { ! ps -u "$(stat -c %U "$1")" -o args= 2>/dev/null | grep -vqE 'Runner\.Listener|run(svc|-helper)?\.sh|rootlesskit|dockerd|containerd|slirp4netns|^/proc/self/exe|^$'; }
# runner fermo: nessun Worker (il job) vivo nella sua cartella
runner_idle() { ! pgrep -f "^$1/bin/Runner.Worker" >/dev/null 2>&1 && ! pgrep -f "$1/bin.*/Runner.Worker" >/dev/null 2>&1; }
ok_now() { [ -z "$DRY" ] && [ -z "${NODE_DISK_FREE_PCT:-}" ] && [ "$(free_pct)" -ge "$TARGET" ]; }

offload_copies() {  # giorni per le condivise
  for d in "$OFF"/w/*/; do d=${d%/}; [ -d "$d" ] || continue
    case "$d" in
      *_r[0-9]*) idle_min "$d" 180 && drop offload-private "$d" ;;
      *) [ -z "$(find "$d/.offload-manifest" -mtime -"$1" 2>/dev/null)" ] && idle_min "$d" 180 && drop offload-copie "$d" ;;
    esac
  done
}
preview_copies() {  # giorni
  for f in "$OFF"/dr/*.last; do [ -e "$f" ] || continue; k=${f%.last}
    [ -n "$(find "$f" -mtime -"$1" 2>/dev/null)" ] && continue
    s=$(cat "$k.sid" 2>/dev/null); [ -n "$s" ] && pgrep -s "$s" >/dev/null 2>&1 && continue
    drop anteprime "$k"; [ -z "$DRY" ] && rm -f "$k.sid" "$k.install.log" "$f"
  done
}
runner_dirs() { ls -d "$SRV"/*runner* "$SRV"/runner-* 2>/dev/null | sort -u; }
# 07/12: tenere solo l'ultima revisione toglieva i browser di Playwright 1.64.1 (chromium-1248, webkit-2370) mentre le copie
# offload di Zeno li usavano: 1.65 ne ha di piu' nuovi, e i test di zeno-api fallivano con «Executable doesn't exist» 15 minuti
# dopo l'install. Qui la stessa regola del GC di Playwright: una revisione resta finche' un pacchetto installato (link vivo in
# .links, cartella col suo browsers.json) la chiede; le copie ferme le toglie offload_copies, e i loro browser escono al giro dopo.
playwright_used() {  # cartelle dei browser chieste dai pacchetti Playwright ancora presenti
  python3 - "$1" <<'PY' 2>/dev/null
import json, os, sys
pw = sys.argv[1]; links = os.path.join(pw, ".links")
for f in (os.listdir(links) if os.path.isdir(links) else []):
    try:
        t = open(os.path.join(links, f)).read().strip()
        for b in json.load(open(os.path.join(t, "browsers.json")))["browsers"]:
            for r in {b["revision"], *(b.get("revisionOverrides") or {}).values()}:
                print(os.path.join(pw, b["name"].replace("-", "_") + "-" + r))
    except Exception:
        pass
PY
}
playwright_old() {  # tiene l'ultima versione di ogni browser per cartella, e ogni revisione ancora chiesta da un pacchetto
  for pw in /srv/*/.cache/ms-playwright /home/*/.cache/ms-playwright /root/.cache/ms-playwright; do [ -d "$pw" ] || continue
    local used; used=$(playwright_used "$pw")
    for fam in $(ls "$pw" | sed -n 's/-[0-9]*$//p' | sort -u); do
      while read -r d; do printf '%s\n' "$used" | grep -qxF -- "$d" || drop playwright "$d"; done < <(ls -d "$pw/$fam"-[0-9]* 2>/dev/null | sort -V | head -n -1)
    done
  done
}

# Cargo target/ inside the shared offload copies (17/12: 32 GB of test binaries in topics-app services/channels)
# and the Topics node's shared CARGO_TARGET_DIR (worktrees/_cache/cargo): a shared copy stays alive as long as runs
# use it, so the 7-day rule never fires, and cargo never collects the artifacts of past builds.
# 18/12: the 10 GB cap alone never fired (targets of 2.7, 4.8 and 6.4 GB, untouched for 1 to 4 days, 14 GB together):
# what matters is age, not size. A target nobody wrote for TARGET_IDLE_H hours (24) is no longer a warm build, so it
# goes at any size; a busy one keeps the TARGET_CAP_GB cap (10). Below the threshold the idle window drops to 3 hours,
# before the CI caches: those rebuild in seconds, then come back and keep the disk on the threshold (the churn the
# rate alarm kept reporting as a new basin).
# Only with no process inside the copy and nothing written in target/ for 30 minutes; the next build recreates it.
cargo_targets() {  # cap in GB (0 = all), idle minutes that drop a target at any size
  local t c
  for t in "$OFF"/w/*/target "$OFF"/w/*/*/target "$OFF"/w/*/*/*/target "$CARGO_SHARED"/*; do
    [ -f "$t/CACHEDIR.TAG" ] || continue
    case "$t" in "$OFF"/w/*) c=${t#"$OFF"/w/}; c="$OFF/w/${c%%/*}" ;; *) c=$t ;; esac
    busy "$c" && continue
    idle_min "$t" 30 3 || continue
    if ! idle_min "$t" "$2" 3; then
      [ "$1" -gt 0 ] && [ "$(du -xsm "$t" 2>/dev/null | cut -f1)" -lt $(( $1 * 1024 )) ] && continue
    fi
    drop cargo-target "$t"
  done
}

# Scratch folders the topics-app test preload makes under /tmp (topics-tt-*, one per bun process, plus the test data
# and no-home folders): a process killed before its exit hook leaves one behind. 17/12: 11,437 of them (1.7 GB) in
# one day, while the OOM loop killed test processes. Always, one day after the last write, never with a process inside.
test_scratch() {
  local d
  for d in "$TMP_ROOT"/topics-tt-* "$TMP_ROOT"/topics-test-data-* "$TMP_ROOT"/topics-test-no-home-*; do
    [ -d "$d" ] && idle_min "$d" 1440 1 && drop test-tmp "$d"
  done
}

# cache dei runner, di offload e del nodo Topics: tetto CACHE_CAP_GB per cartella (4) sempre, tutte sotto soglia;
# solo con l'utente fermo (si ricostruiscono al prossimo install)
caches() {  # tetto in GB (0 = tutte)
  for h in /srv/*-rh-* /srv/rh-* /srv/offload /home/topics; do [ -d "$h" ] && user_idle "$h" || continue
    for c in "$h"/.bun/install/cache "$h"/.npm/_cacache "$h"/.local/share/pnpm "$h"/.cache/*next-cache* "$h"/setup-pnpm; do
      [ -d "$c" ] || continue
      [ "$1" -gt 0 ] && [ "$(du -xsm "$c" 2>/dev/null | cut -f1)" -lt $(( $1 * 1024 )) ] && continue
      drop cache "$c"
    done
  done
  # A busy owner (offload is never idle): the cache stays, only files nobody read for CACHE_STALE_DAYS days go, and only
  # from caches that fetch a missing file again. Never bun or uv: they trust an extracted package as it is, so one file
  # gone installs a broken package with exit 0 (23/12, bun 1.4.2). Those go whole, when the owner is idle.
  local n
  for h in "$OFF" "$TOPICS_HOME"; do [ -d "$h" ] && ! user_idle "$h" || continue
    for c in "$h"/.npm/_cacache "$h"/.local/share/pnpm/store "$h"/.cache/pnpm "$h"/.cache/pip; do
      [ -d "$c" ] || continue
      [ "$1" -gt 0 ] && [ "$(du -xsm "$c" 2>/dev/null | cut -f1)" -lt $(( $1 * 1024 )) ] && continue
      n=$(find "$c" -xdev -type f -atime +"${CACHE_STALE_DAYS:-2}" -printf '%s\n' 2>/dev/null | awk '{s+=$1} END{printf "%d", s/1048576}')
      [ "${n:-0}" -gt 0 ] || continue
      BASIN[cache-stale]=$(( ${BASIN[cache-stale]:-0} + n )); FREED=$((FREED + n))
      if [ -n "$DRY" ]; then log "toglierei cache-stale ${n}M $c"
      else log "tolgo cache-stale ${n}M $c"; find "$c" -xdev -type f -atime +"${CACHE_STALE_DAYS:-2}" -delete 2>/dev/null; fi
    done
  done
}

# Docker rootless di offload (install-offload-docker.sh): il suo data-root e' un file loop col suo tetto, quindi non libera
# il disco del nodo ma tiene spazio dentro il tetto. Sempre: container fermi, immagini orfane e cache di build piu' vecchie
# di un giorno. Tetto oltre DOCKER_CAP_PCT% (80): anche le immagini non usate da un'ora. I volumi (i DB degli staging) mai.
DOCKER_MOUNT=${NODE_DISK_DOCKER_MNT:-/srv/offload-docker}
docker_basin() {
  mountpoint -q "$DOCKER_MOUNT" 2>/dev/null || return 0
  local u; u=$(id -u offload 2>/dev/null) || return 0
  [ -S "/run/user/$u/docker.sock" ] || return 0
  dk() { runuser -u offload -- env DOCKER_HOST="unix:///run/user/$u/docker.sock" docker "$@" >/dev/null 2>&1; }
  local pct before after
  pct=$(df --output=pcent "$DOCKER_MOUNT" | awk 'NR==2{print $1+0}'); before=$(df -BM --output=used "$DOCKER_MOUNT" | awk 'NR==2{print $1+0}')
  if [ -n "$DRY" ]; then log "pulirei docker (tetto al ${pct}%)"; return 0; fi
  dk container prune -f --filter until=24h; dk image prune -f --filter until=24h; dk builder prune -f --filter until=24h
  [ "$pct" -ge "${DOCKER_CAP_PCT:-80}" ] && { log "docker al ${pct}% del tetto: tolgo le immagini non usate"; dk image prune -af --filter until=1h; dk builder prune -af; }
  after=$(df -BM --output=used "$DOCKER_MOUNT" | awk 'NR==2{print $1+0}')
  [ "$before" -gt "$after" ] && BASIN[docker]=$(( ${BASIN[docker]:-0} + before - after ))
  return 0
}

# Diagnostic logs of the GitHub runners (_diag: Runner_*.log, Worker_*.log, pages/, blocks/): the runner never prunes
# them. 20/12: 9.7 GB over 14 runners, ~100 MB a day each, the base that kept the disk near the threshold so every CI
# wave crossed it. The job logs are already on GitHub; a file nobody wrote for DIAG_DAYS days (3) goes.
runner_diag() {
  local r n mb
  for r in $(runner_dirs); do [ -d "$r/_diag" ] || continue
    n=$(find "$r/_diag" -type f -mtime +"${DIAG_DAYS:-3}" 2>/dev/null | wc -l); [ "$n" -gt 0 ] || continue
    mb=$(find "$r/_diag" -type f -mtime +"${DIAG_DAYS:-3}" -printf '%s\n' 2>/dev/null | awk '{s+=$1} END{printf "%d", s/1048576}')
    BASIN[runner-diag]=$(( ${BASIN[runner-diag]:-0} + mb )); FREED=$((FREED + mb))
    if [ -n "$DRY" ]; then log "toglierei runner-diag ${mb}M $r/_diag ($n file)"
    else log "tolgo runner-diag ${mb}M $r/_diag ($n file)"; find "$r/_diag" -type f -mtime +"${DIAG_DAYS:-3}" -delete 2>/dev/null; fi
  done
}

# Every runner user carries its own copy of the same Playwright browsers, runner externals (node20/24), Rust
# toolchains and setup-* tool cache. 20/12: 28 GB of identical files over 39 runner folders, so the disk sat at 73%
# and a CI wave of 15-20 GB crossed the threshold, the guard dropped the CI caches and they came back (the churn the
# rate alarm read as a new basin). Once a day identical files of at least 1 MB (same content and mode) become hard
# links; the shared inode goes to root and read-only, so no runner user can change what another one runs. A user can
# still delete or replace its own copy (the folder is its own), and a new download simply gets linked the next day.
DEDUP_STAMP=${STATE%/*}/dedup.stamp
runner_dedup() {
  [ -n "$DRY" ] || [ -z "$(find "$DEDUP_STAMP" -mmin -1380 2>/dev/null)" ] || return 0
  command -v hardlink >/dev/null 2>&1 || return 0
  local dirs=() d before after n
  for d in "$SRV"/*/.cache/ms-playwright "$SRV"/*/externals "$SRV"/*/.rustup/toolchains "$SRV"/*/_work/_tool; do
    [ -d "$d" ] && dirs+=("$d"); done
  [ ${#dirs[@]} -gt 1 ] || return 0
  if [ -n "$DRY" ]; then
    n=$(hardlink -n -o -t -s 1M "${dirs[@]}" 2>/dev/null | awk '/^Linked:/{print $2}')
    log "unirei ${n:-0} file uguali fra i runner"; return 0
  fi
  before=$(df -BM --output=avail / | awk 'NR==2{print $1+0}')
  n=$(hardlink -o -t -s 1M "${dirs[@]}" 2>/dev/null | awk '/^Linked:/{print $2}')
  find "${dirs[@]}" -type f -links +1 -size +1023k ! -user root -exec chown root:root {} + -exec chmod a-w {} + 2>/dev/null
  after=$(df -BM --output=avail / | awk 'NR==2{print $1+0}')
  [ "$after" -gt "$before" ] && { BASIN[dedup]=$(( after - before )); FREED=$((FREED + after - before)); }
  log "uniti ${n:-0} file uguali fra i runner, liberati $(( after - before )) MB"
  touch "$DEDUP_STAMP"
}

# The private /tmp of every runner unit (PrivateTmp) outlives its jobs and nothing else looks inside it. 23/12: 15 GB,
# 14,000 miniflare folders among them. ci-job-done.sh empties it after each topics-app job; this is the net for the
# runners of the other repos. No job lasts JOB_TMP_IDLE_MIN minutes (360).
# An entry goes only when nothing in it, itself included, was written or created that recently (mtime or ctime: tar,
# cp -a and unzip keep old mtimes), and that is read again right before its removal. Never decide from a list of what
# is recent taken earlier: jobs write meanwhile, and what one just created is missing from the list (23/12, rustup's
# download removed under it, run 51225852680). A find that fails keeps the entry.
job_stale() {  # entry
  local recent idle=${JOB_TMP_IDLE_MIN:-360}
  [ -e "$1" ] || return 1
  recent=$(find "$1" -xdev \( -mmin -"$idle" -o -cmin -"$idle" \) -print -quit 2>/dev/null) || return 1
  [ -z "$recent" ]
}
# One line per unit, not per entry: there are thousands.
job_tmp() {
  local u d mb
  for u in "$TMP_ROOT"/systemd-private-*runner@*/tmp; do
    [ -d "$u" ] || continue
    local old=()
    for d in "$u"/*; do job_stale "$d" && old+=("$d"); done
    [ ${#old[@]} -gt 0 ] || continue
    mb=$(printf '%s\0' "${old[@]}" | du -xscm --files0-from=- 2>/dev/null | tail -1 | cut -f1); mb=${mb:-0}
    BASIN[job-tmp]=$(( ${BASIN[job-tmp]:-0} + mb )); FREED=$((FREED + mb))
    if [ -n "$DRY" ]; then log "toglierei job-tmp ${mb}M $u (${#old[@]} voci)"
    else log "tolgo job-tmp ${mb}M $u (${#old[@]} voci)"
      for d in "${old[@]}"; do job_stale "$d" && rm -rf --one-file-system "$d"; done
    fi
  done
}

BEFORE=$(free_pct)
# --- sempre ---
docker_basin
offload_copies 7
preview_copies 7
for d in "$OFF"/cestino/*; do [ -e "$d" ] && [ -n "$(find "$d" -maxdepth 0 -mtime +1)" ] && drop cestino "$d"; done
for r in $(runner_dirs); do runner_idle "$r" || continue
  for t in "$r"/_work/_temp/*; do [ -e "$t" ] && idle_min "$t" 120 && drop runner-temp "$t"; done; done
playwright_old
caches "${CACHE_CAP_GB:-4}"
cargo_targets "${TARGET_CAP_GB:-10}" $(( ${TARGET_IDLE_H:-24} * 60 ))
test_scratch
job_tmp
runner_diag
runner_dedup

# --- sotto soglia: fino all'obiettivo, dal meno costoso ---
PRESSURE=0
if [ "$(free_pct)" -lt "$THRESHOLD" ]; then
  PRESSURE=1; log "sotto il ${THRESHOLD}% libero ($(free_pct)%): pulizia fino al ${TARGET}%"
  ok_now || offload_copies 1
  ok_now || preview_copies 1
  ok_now || for d in "$OFF"/cestino/*; do [ -e "$d" ] && [ -n "$(find "$d" -maxdepth 0 -mmin +120)" ] && drop cestino "$d"; done
  ok_now || for d in /var/tmp/zeno-e2e-*; do [ -d "$d" ] && idle_min "$d" 1440 1 && drop e2e-stack "$d"; done
  ok_now || cargo_targets "${TARGET_CAP_GB:-10}" 180
  ok_now || caches 0
  ok_now || for w in /home/topics/.topics/worktrees/*/*/node_modules; do [ -d "$w" ] && idle_min "$(dirname "$w")" 10080 1 && drop worktree-moduli "$w"; done
  ok_now || for r in $(runner_dirs); do for w in "$r"/_work/*/; do w=${w%/}; case "$w" in */_temp|*/_actions|*/_tool) continue ;; esac
    runner_idle "$r" && drop runner-work "$w"; done; done
fi

AFTER=$(free_pct)
RED=0; [ "$AFTER" -lt "$THRESHOLD" ] && RED=1
b=""; for k in "${!BASIN[@]}"; do b+="${b:+,}\"$k\":${BASIN[$k]}"; done
printf '{"at":%s,"before_pct":%s,"free_pct":%s,"free_gb":%s,"soglia":%s,"obiettivo":%s,"pressure":%s,"freed_mb":%s,"dry":%s,"rosso":%s,"basins_mb":{%s}}\n' \
  "$(date +%s)" "$BEFORE" "$AFTER" "$(free_gb)" "$THRESHOLD" "$TARGET" "$PRESSURE" "$FREED" "$([ -n "$DRY" ] && echo true || echo false)" \
  "$([ $RED = 1 ] && echo true || echo false)" "$b" > "$STATE.t" && mv "$STATE.t" "$STATE"
if [ $RED = 1 ]; then
  logger -p user.crit "node-disk-guard: RED, ${AFTER}% libero dopo la pulizia (soglia ${THRESHOLD}%)"
  echo "RED: ${AFTER}% libero dopo la pulizia (soglia ${THRESHOLD}%)"; exit 1
fi
echo "ok: ${AFTER}% libero (prima ${BEFORE}%), liberati ${FREED} MB"
exit 0
