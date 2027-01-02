#!/bin/bash
# node-disk-guard: guardiano del disco di topics-permanent-node (timer node-disk-guard.timer, ogni 15 minuti).
# 06/12: disco al 98% (8 GB liberi su 301). Il bacino era offload: 188 copie private <repo>_r<pid> da ~1 GB che
# nessuno toglieva (cura alla fonte in ~/bin/offload-hetzner del Mac: la copia privata si toglie a fine giro).
# Qui la rete per tutti i bacini del nodo, misurati uno per uno:
#   sempre      copie offload private ferme da 3 ore, copie condivise e anteprime devremote ferme da 7 giorni,
#               cestino offload oltre 2 giorni, Cestino di Topics (file uguali uniti, voci oltre 14 giorni),
#               _work/_temp dei runner fermi, browser Playwright non piu' l'ultimo,
#               target cargo fermi da 24 ore (o oltre 10 GB), anche quelli lasciati sotto /root e /tmp, cartelle /tmp dei test di topics-app ferme da 1 giorno, /tmp privati dei runner fermi da 6 ore
#   sotto THRESHOLD% libero (25), fino a TARGET% (40), in ordine dal meno costoso da rifare:
#               copie offload senza processi ne' scritture da 6 ore (dalla piu' vecchia), anteprime ferme da 1 giorno, stack e2e /var/tmp fermi da 1 giorno, target cargo fermi da 3 ore,
#               cache dei runner fermi (bun, npm, pnpm, next), node_modules dei worktree Topics fermi da 7 giorni, checkout _work dei runner fermi
#   under 12 GB free: the shared cargo folders are emptied without waiting for idle minutes (cargo_emergency)
# Mai, in nessuno dei due casi, una copia offload col file di vita del giro fresco (w/.vivi).
# "Fermo" = nessun processo con cwd o eseguibile li' dentro, e per le cache nessun processo dell'utente proprietario.
# Mai toccati: dati del nodo Topics (~topics fuori dal Cestino, dai node_modules dei worktree e dalla cache cargo condivisa,
# primary-precopy), /root tranne i target cargo fermi, sistema.
# Scrive lo stato in $STATE (lo legge il maintainer del Mac via ssh) ed esce 1 se dopo la pulizia resta sotto THRESHOLD:
# quello e' il rosso, il guardiano da solo non basta.
# Prove: NODE_DISK_FREE_PCT finge la percentuale libera, NODE_DISK_DRY=1 elenca senza cancellare,
# NODE_DISK_STATE sposta lo stato, NODE_DISK_OFFLOAD la cartella di offload (test-node-disk-guard-alive.sh). Ricetta: deploy/permanent-node/install-node-disk-guard.sh.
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
ROOT_HOME=${NODE_DISK_ROOT_HOME:-/root}
CGROUP_ROOT=${NODE_DISK_CGROUP:-/sys/fs/cgroup}
TMP_OWNER=${NODE_DISK_TMP_OWNER:-0}  # uid systemd creates the private /tmp folders with
mkdir -p "$(dirname "$STATE")"
log() { echo "$*"; }

free_pct() {
  [ -n "${NODE_DISK_FREE_PCT:-}" ] && { echo "$NODE_DISK_FREE_PCT"; return; }
  df -B1M --output=avail,size / | awk 'NR==2{printf "%d", $1*100/$2}'
}
free_gb() { df -BG --output=avail / | awk 'NR==2{print $1+0}'; }

# cartelle con un processo vivo dentro (cwd o eseguibile): mai toccate
busy_list() { local p; for p in /proc/[0-9]*; do readlink "$p/cwd"; readlink "$p/exe"; done 2>/dev/null | sort -u; }
BUSY=$(busy_list)
# A missing measure never deletes, anywhere below: a command that fails means "in use", not "nothing there".
busy() { [ -n "$BUSY" ] || return 0; printf '%s\n' "$BUSY" | grep -qF -- "$1/" || printf '%s\n' "$BUSY" | grep -qxF -- "$1"; }
FREED=0; declare -A BASIN
drop() {  # bacino cartella [check...]: the check is run again after the measure, right before the removal
  local b=$1 d=$2 mb
  shift 2
  [ -e "$d" ] || return 0
  busy "$d" && return 0
  mb=$(du -xsm "$d" 2>/dev/null | cut -f1); mb=${mb:-0}
  if [ $# -gt 0 ]; then "$@" || return 0; fi  # du takes long: a job may have started meanwhile
  BASIN[$b]=$(( ${BASIN[$b]:-0} + mb )); FREED=$((FREED + mb))
  if [ -n "$DRY" ]; then log "toglierei $b ${mb}M $d"; else log "tolgo $b ${mb}M $d"; rm -rf --one-file-system "$d"; fi
}
idle_min() { local out; out=$(find "$1" -maxdepth "${3:-0}" -mmin -"$2" -print -quit 2>/dev/null) || return 1; [ -z "$out" ]; }
# utente fermo: nessun suo processo oltre al Listener del runner (che vive sempre e non tocca le cache)
# ps lists every process, never `ps -u`: that one exits 1 both on a user with no process and on a failure.
user_idle() {
  local uid all theirs
  uid=$(stat -c %u "$1" 2>/dev/null) || return 1
  all=$(ps -e -o euid=,args= 2>/dev/null) || return 1
  [ -n "$all" ] || return 1
  theirs=$(printf '%s\n' "$all" | awk -v u="$uid" '$1==u{sub(/^ *[0-9]+ */,""); print}') || return 1
  printf '%s\n' "$theirs" | grep -vqE 'Runner\.Listener|run(svc|-helper)?\.sh|rootlesskit|dockerd|containerd|slirp4netns|^/proc/self/exe|^$'
  [ $? -eq 1 ]  # 1: no other process. 0: busy. 2: grep failed
}
# runner fermo: nessun Worker (il job) vivo nella sua cartella
# pgrep: 1 is "no match". Anything else is a match or a failure.
no_match() { pgrep "$@" >/dev/null 2>&1; [ $? -eq 1 ]; }
runner_idle() { no_match -f "^$1/bin/Runner.Worker" && no_match -f "$1/bin.*/Runner.Worker"; }
ok_now() { [ -z "$DRY" ] && [ -z "${NODE_DISK_FREE_PCT:-}" ] && [ "$(free_pct)" -ge "$TARGET" ]; }

not_newer() {  # file days: not written in the last N days (a copy without the file counts as old)
  local out
  [ -e "$1" ] || return 0
  out=$(find "$1" -mtime -"$2" 2>/dev/null) || return 1
  [ -z "$out" ]
}
# A copy whose run is alive (10/12): offload-hetzner on the Mac writes w/.vivi/<copy> and touches it every 2 minutes for
# as long as the run lasts. The folder's date is not enough (rsync -a puts back the Mac's, days old) and a long run may
# write nothing: a file touched less than ALIVE_MIN minutes ago (120) means the copy is in use.
ALIVE_MIN=${NODE_DISK_ALIVE_MIN:-120}
alive() {  # copy
  local out f="$OFF/w/.vivi/${1##*/}"
  [ -e "$f" ] || return 1
  out=$(find "$f" -maxdepth 0 -mmin +"$ALIVE_MIN" 2>/dev/null) || return 0
  [ -z "$out" ]
}
offload_copies() {  # giorni per le condivise
  for d in "$OFF"/w/*/; do d=${d%/}; [ -d "$d" ] || continue
    alive "$d" && continue
    case "$d" in
      *_r[0-9]*) idle_min "$d" 180 && drop offload-private "$d" ;;
      *) not_newer "$d/.offload-manifest" "$1" && idle_min "$d" 180 && drop offload-copie "$d" ;;
    esac
  done
}
# Below the threshold a working copy lives by its use, not by the calendar: on 23/12 one busy day made 64 GB of copies
# of 0.4-2 GB each, none a day old, so the 1-day rule freed almost nothing.
COPY_IDLE_MIN=${COPY_IDLE_MIN:-360}
# Last time something was written or created in the copy, in epoch seconds. Creation counts through the ctime of the
# folders: a fresh extraction keeps the archive's old mtimes. Never the ctime of files: package managers hard link
# them from the cache into every copy, so it moves whenever another copy links or drops the same file.
copy_written() (  # folder
  set -o pipefail
  find "$1" -xdev \( -type d -printf '%C@\n' \) , -printf '%T@\n' 2>/dev/null |
    awk '$1>m{m=$1} END{if (!m) exit 1; printf "%d\n", m}'
)
copy_old() { [ $(( ${NODE_DISK_NOW:-$(date +%s)} - $1 )) -ge $(( COPY_IDLE_MIN * 60 )) ]; }  # last write, epoch
# Read again right before the removal: writes first (the long walk), the processes last.
copy_free() {  # folder
  local w
  w=$(copy_written "$1") && copy_old "$w" && ! alive "$1" || return 1
  BUSY=$(busy_list)
  ! busy "$1"
}
offload_pressure() {  # oldest first, until the disk is back over the target
  local d w
  while IFS=' ' read -r -d '' w d; do
    [[ $(free_pct) =~ ^[0-9]+$ ]] || return 0
    ok_now && return 0
    du -xsm "$d" >/dev/null 2>&1 || continue  # drop() goes on without a size, a copy does not
    drop offload-copie "$d" copy_free "$d"
  done < <(for d in "$OFF"/w/*/; do d=${d%/}
      [ -d "$d" ] && [ ! -L "$d" ] && ! alive "$d" && ! busy "$d" || continue
      w=$(copy_written "$d") && copy_old "$w" && printf '%s %s\0' "$w" "$d"
    done | sort -z -n)
}
preview_copies() {  # giorni
  for f in "$OFF"/dr/*.last; do [ -e "$f" ] || continue; k=${f%.last}
    not_newer "$f" "$1" || continue
    s=""; if [ -e "$k.sid" ]; then s=$(cat "$k.sid" 2>/dev/null) || continue; fi
    [ -z "$s" ] || no_match -s "$s" || continue
    drop anteprime "$k"; [ -z "$DRY" ] && [ ! -e "$k" ] && rm -f "$k.sid" "$k.install.log" "$f"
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
    local used; used=$(playwright_used "$pw") || continue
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
under_cap() {  # folder GB: true also when the size cannot be read
  local out
  out=$(du -xsm "$1" 2>/dev/null) || return 0
  [ "${out%%[!0-9]*}" -lt $(( $2 * 1024 )) ]
}
# The fourth level is a Topics checkout inside a copy: w/<copy>/repo/native/<program>/target. A folder of w can also be
# the target itself (CARGO_TARGET_DIR=/srv/offload/w/<name>): on 01/01/2027 one went from 11 to 48 GB in three hours and
# nobody looked at it, because it has no target/ inside.
cargo_targets() {  # cap in GB (0 = all), idle minutes that drop a target at any size
  local t c why
  for t in "$OFF"/w/* "$OFF"/w/*/target "$OFF"/w/*/*/target "$OFF"/w/*/*/*/target "$OFF"/w/*/*/*/*/target "$CARGO_SHARED"/*; do
    [ -f "$t/CACHEDIR.TAG" ] || continue
    why=""
    case "$t" in
      "$OFF"/w/*) c=${t#"$OFF"/w/}; c="$OFF/w/${c%%/*}"; alive "$c" && why="the run of its copy is alive" ;;
      *) c=$t ;;
    esac
    if [ -z "$why" ] && busy "$c"; then why="a process works inside"; fi
    if [ -z "$why" ] && ! idle_min "$t" 30 3; then why="written in the last 30 minutes"; fi
    if [ -n "$why" ]; then
      [ "$1" -gt 0 ] && ! under_cap "$t" "$1" && log "keeping cargo-target $t over the ${1}G cap: $why"
      continue
    fi
    if ! idle_min "$t" "$2" 3; then
      [ "$1" -gt 0 ] && under_cap "$t" "$1" && continue
    fi
    drop cargo-target "$t"
  done
}

# Emergency for the shared cargo folders (30/12: one grew to 15.8 GB in under two hours and left 4.3 GB free; cards
# compile back to back, so it never had 30 idle minutes). Under EMERGENCY_GB free (12) a folder is emptied when no
# cargo or rustc runs for its owner and nothing holds a file in it. Cargo's own locks are taken first and held until
# the end, so a build that starts meanwhile waits. The lock files and CACHEDIR.TAG stay: without its lock file the
# next cargo would make a new one and go ahead, and cargo writes the tag only when it creates the folder.
EMERGENCY_GB=${NODE_DISK_CARGO_FREE_GB:-12}
disk_low() {  # false when the free space cannot be read
  local gb=${NODE_DISK_FREE_GB:-}
  [ -n "$gb" ] || gb=$(df -B1M --output=avail "$CARGO_SHARED" 2>/dev/null | awk 'NR==2{print int($1/1024)}')
  [[ $gb =~ ^[0-9]+$ ]] && [ "$gb" -lt "$EMERGENCY_GB" ]
}
cargo_running() {  # folder: true when its owner has a build alive, and when that cannot be read
  local uid all
  uid=$(stat -c %u "$1" 2>/dev/null) || return 0
  all=$(ps -e -o euid=,comm= 2>/dev/null) || return 0
  [ -n "$all" ] || return 0
  printf '%s\n' "$all" |
    awk -v u="$uid" '$1==u && $2 ~ /^(cargo|cargo-.*|rustc|rustdoc|clippy-driver|build-script-.*)$/{f=1} END{exit !f}'
  [ $? -ne 1 ]  # 1: none. 0: running. 2: awk failed
}
# True when a live process has its cwd, executable, an open or a mapped file under the folder, and when a live process
# cannot be read. The guard runs as root; without root (the tests) other users' processes are unreadable by design.
# Lock files are left out: the guard holds them itself, and a cargo holding one is caught by cargo_running.
open_under() {  # resolved folder
  local p argv out
  for p in /proc/[0-9]*; do
    argv=()
    if ! { mapfile -d '' argv < "$p/cmdline"; } 2>/dev/null; then [ -d "$p" ] && return 0; continue; fi
    [ ${#argv[@]} -gt 0 ] || continue  # a zombie or a kernel thread holds nothing
    out=$(find "$p/cwd" "$p/exe" "$p/fd" -ignore_readdir_race -maxdepth 1 -type l -printf '%l\n' 2>/dev/null &&
      cat "$p/maps" 2>/dev/null) || { [ "$EUID" -eq 0 ] && [ -d "$p" ] && return 0; }
    out=$(printf '%s\n' "$out" | grep -v '/\.cargo-lock$')
    case $'\n'"$out"$'\n' in *"$1/"*|*$'\n'"$1"$'\n'*) return 0 ;; esac
  done
  return 1
}
in_use() {  # folder, resolved folder: says why it must stay, nothing when it is free
  if cargo_running "$1"; then echo "cargo or rustc is running"; elif open_under "$2"; then echo "a file inside is open"; fi
}
empty_shared() {  # folder
  local t=$1 real locks lock fd fds=() why="" before after mb
  # nothing but locks and tag: already emptied
  [ -n "$(find "$t" -xdev -type f ! -name .cargo-lock ! -path "$t/CACHEDIR.TAG" -print -quit 2>/dev/null)" ] || return 0
  real=$(readlink -f "$t") || why="path not readable"
  locks=$(find "$t" -maxdepth 3 -type f -name .cargo-lock 2>/dev/null) || why="cargo locks not readable"
  while [ -z "$why" ] && IFS= read -r lock; do
    [ -n "$lock" ] || continue
    # read only: never create or truncate a lock, a root-owned one would stop the owner's next build
    if ! { exec {fd}<"$lock"; } 2>/dev/null; then why="cargo lock not readable"; break; fi
    fds+=("$fd")
    flock -n "$fd" 2>/dev/null || why="cargo lock not taken"
  done <<<"$locks"
  [ -n "$why" ] || why=$(in_use "$t" "$real")
  if [ -z "$why" ]; then
    before=$(du -xsm "$t" 2>/dev/null | cut -f1)
    [[ $before =~ ^[0-9]+$ ]] || why="size not readable"
  fi
  # Asked again: `du` on 15 GB takes long enough for a build to start, and the delete would take its files away.
  [ -n "$why" ] || why=$(in_use "$t" "$real")
  if [ -n "$why" ]; then
    log "keeping cargo-shared $t: $why"
  else
    after=0
    if [ -z "$DRY" ]; then
      # folders that still hold a lock file refuse the delete, which is what we want
      find "$t" -xdev -mindepth 1 -depth ! -name .cargo-lock ! -path "$t/CACHEDIR.TAG" -delete 2>/dev/null
      after=$(du -xsm "$t" 2>/dev/null | cut -f1); [[ $after =~ ^[0-9]+$ ]] || after=$before
    fi
    mb=$((before - after)); BASIN[cargo-shared]=$(( ${BASIN[cargo-shared]:-0} + mb )); FREED=$((FREED + mb))
    log "$([ -n "$DRY" ] && echo toglierei || echo tolgo) cargo-shared $(awk -v m="$mb" 'BEGIN{printf "%.1f", m/1024}')G $t"
  fi
  for fd in "${fds[@]}"; do exec {fd}<&-; done
}
cargo_emergency() {
  local t
  disk_low || return 0
  for t in "$CARGO_SHARED"/* "$OFF"/w/*; do
    [ -f "$t/CACHEDIR.TAG" ] && [ ! -L "$t" ] && empty_shared "$t"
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
# A cache goes whole, with its owner idle, or it stays. Never single files picked by age: package managers unpack with
# the archive's old dates, so on 23/12 that rule emptied the bun, uv and pnpm stores of a busy user and left installs
# that exit 0 with broken packages.
caches() {  # tetto in GB (0 = tutte)
  for h in "$SRV"/*-rh-* "$SRV"/rh-* "$OFF" "$TOPICS_HOME"; do [ -d "$h" ] && user_idle "$h" || continue
    for c in "$h"/.bun/install/cache "$h"/.npm/_cacache "$h"/.local/share/pnpm "$h"/.cache/*next-cache* "$h"/setup-pnpm; do
      [ -d "$c" ] || continue
      [ "$1" -gt 0 ] && under_cap "$c" "$1" && continue
      drop cache "$c" user_idle "$h"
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
# Age says nothing about what is read: a running job, or a process left in the unit, may hold an old folder. The
# processes see that /tmp as their own /tmp, so busy() cannot match them: ask the unit's cgroup.
job_cgroup() {  # private tmp folder -> cgroup folder of its unit
  local unit=${1%/tmp} cg
  unit=${unit##*/}; unit=${unit#systemd-private-*-}; unit=${unit%-*}
  cg=$(systemctl show -p ControlGroup --value "$unit" 2>/dev/null) || return 1
  [ -n "$cg" ] && echo "$CGROUP_ROOT$cg"
}
# Prints what the unit's processes hold (cwd, executable, open files). Fails when a job runs in it (Runner.Worker),
# and when the cgroup or a live process cannot be read, or lists no process at all.
job_held() {  # cgroup folder
  local pids pid argv out
  [ -r "$1/cgroup.procs" ] || return 1
  pids=$(find "$1" -name cgroup.procs -exec cat {} + 2>/dev/null) || return 1
  [ -n "$pids" ] || return 1
  for pid in $pids; do
    argv=()
    if ! { mapfile -d '' argv < "/proc/$pid/cmdline"; } 2>/dev/null; then [ -d "/proc/$pid" ] && return 1; continue; fi
    [ ${#argv[@]} -gt 0 ] || continue  # a zombie holds nothing
    case "${argv[*]}" in *Runner.Worker*) return 1 ;; esac
    out=$(find "/proc/$pid/cwd" "/proc/$pid/exe" "/proc/$pid/fd" -ignore_readdir_race -maxdepth 1 -type l -printf '%l\n' 2>/dev/null) ||
      { [ -d "/proc/$pid" ] && return 1; continue; }
    printf '%s\n' "$out"
  done
}
job_holds() {  # held entry: a path under the entry, as the guard or as the unit sees it
  local p
  while IFS= read -r p; do
    case "$p" in "$2"|"$2"/*|"/tmp/${2##*/}"|"/tmp/${2##*/}"/*) return 0 ;; esac
  done <<<"$1"
  return 1
}
# systemd creates both folders as root. /tmp is world writable: anyone can make a folder with such a name, and point
# its `tmp` somewhere else.
job_private() {  # private tmp folder
  local p
  for p in "${1%/tmp}" "$1"; do
    [ ! -L "$p" ] && [ -d "$p" ] && [ "$(stat -c %u "$p" 2>/dev/null)" = "$TMP_OWNER" ] || return 1
  done
}
# One line per unit, not per entry: there are thousands.
job_tmp() {
  local u d mb cg held
  for u in "$TMP_ROOT"/systemd-private-*runner@*/tmp; do
    job_private "$u" || continue
    cg=$(job_cgroup "$u") && held=$(job_held "$cg") || continue
    local old=()
    for d in "$u"/*; do job_stale "$d" && ! job_holds "$held" "$d" && old+=("$d"); done
    [ ${#old[@]} -gt 0 ] || continue
    mb=$(printf '%s\0' "${old[@]}" | du -xscm --files0-from=- 2>/dev/null | tail -1 | cut -f1); mb=${mb:-0}
    BASIN[job-tmp]=$(( ${BASIN[job-tmp]:-0} + mb )); FREED=$((FREED + mb))
    if [ -n "$DRY" ]; then log "toglierei job-tmp ${mb}M $u (${#old[@]} voci)"
    else log "tolgo job-tmp ${mb}M $u (${#old[@]} voci)"
      for d in "${old[@]}"; do
        job_stale "$d" || continue
        held=$(job_held "$cg") || break  # a job started since the listing
        job_holds "$held" "$d" || rm -rf --one-file-system "$d"
      done
    fi
  done
}

# Cargo targets left by one-off jobs outside the offload copies (their own target dir, a clone under a job folder):
# cargo_targets only looks under w/, so 26/12 found 18 GB of them idle for days. Only a target tagged by cargo, which
# the next build writes again, with nothing written for STRAY_IDLE_MIN minutes (1440). Never node_modules: some are
# tools installed once by hand (pw-srv), and nothing puts them back. w/ has its own rule, cestino* goes whole.
# 01/01/2027: agents also build as root, over ssh. One chat left 33 GB in /root/.cache in an hour, the disk was at 5%
# and every round ended red with nothing it could remove: root's home and /tmp follow the same rule.
stray_list() {
  find "$OFF" "$ROOT_HOME" "$TMP_ROOT" -xdev -mindepth 1 -maxdepth 9 \
    \( -type d \( -path "$OFF/w" -o -path "$OFF/dr" -o -path "$OFF/cestino*" -o -name .cargo -o -name .rustup \
      -o -name node_modules -o -path "$TMP_ROOT/systemd-private-*" \) -prune \) \
    -o \( -type f -name CACHEDIR.TAG -exec grep -qs 'created by cargo' {} \; -printf '%h\0' \) 2>/dev/null
}
stray_free() {  # folder
  local w owner
  w=$(copy_written "$1") && COPY_IDLE_MIN=${STRAY_IDLE_MIN:-1440} copy_old "$w" || return 1
  BUSY=$(busy_list)
  # a build or a server runs beside its output, not inside it; these folders are shared by unrelated processes
  owner=${1%/*}
  case "$owner" in */.cache|"$ROOT_HOME"|"$TMP_ROOT") ;; *) ! busy "$owner" || return 1 ;; esac
  ! busy "$1"
}
stray_builds() {
  local d
  while IFS= read -r -d '' d; do
    stray_free "$d" && drop stray-build "$d" stray_free "$d"
  done < <(stray_list)
}

# Build cache of the rootless Docker a runner user keeps (/run/<user>/docker.sock): nothing pruned it (26/12: 7.5 GB
# reclaimable). Only the build cache older than a day: images and volumes stay.
RUN_ROOT=${NODE_DISK_RUN:-/run}
ci_docker_cache() {
  local s u before after
  for s in "$RUN_ROOT"/*/docker.sock; do [ -S "$s" ] || continue
    u=$(stat -c %U "$s" 2>/dev/null) && [ "$u" != root ] || continue
    if [ -n "$DRY" ]; then log "pulirei la cache di build docker di $u"; continue; fi
    before=$(df -BM --output=avail / | awk 'NR==2{print $1+0}')
    runuser -u "$u" -- env DOCKER_HOST="unix://$s" docker builder prune -f --filter until=24h >/dev/null 2>&1
    after=$(df -BM --output=avail / | awk 'NR==2{print $1+0}')
    [ "$after" -gt "$before" ] && { BASIN[ci-docker]=$(( ${BASIN[ci-docker]:-0} + after - before )); FREED=$((FREED + after - before)); }
  done
}

# Bins of offload. A name that starts with a dot counts too: `cestino*/*` does not match it, and 3.9 GB of browser
# caches stayed there five days (01/01/2027). The age is the ctime: moving a folder sets it, its mtime stays old.
empty_bins() {  # minutes
  local d
  while IFS= read -r -d '' d; do drop cestino "$d"
  done < <(find "$OFF"/cestino*/ -mindepth 1 -maxdepth 1 -cmin +"$1" -print0 2>/dev/null)
}

# Topics moves the checkouts of closed cards to its user's trash, and on Linux nothing empties it: 14.9 GB in five days
# (01/01/2027), 43 copies of one repository. Once a day identical files become hard links, which loses nothing (2.2 GB
# left); an entry goes TRASH_DAYS after the date written when it was thrown away. Without a date it stays. Nobody looks
# inside before that, and some hold work that is nowhere else: 60 days, no longer 14 (02/01/2027). What Topics removes
# now goes to its own Trash, which looks.
TRASH_STAMP=${STATE%/*}/trash.stamp
topics_trash() {
  local trash=$TOPICS_HOME/.local/share/Trash info at entry before after now=${NODE_DISK_NOW:-$(date +%s)}
  for info in "$trash"/info/*.trashinfo; do
    at=$(sed -n 's/^DeletionDate=//p' "$info" 2>/dev/null | head -1)
    [ -n "$at" ] && at=$(date -d "$at" +%s 2>/dev/null) || continue
    [ $((now - at)) -ge $(( ${TRASH_DAYS:-60} * 86400 )) ] || continue
    entry=$trash/files/$(basename "$info" .trashinfo)
    drop topics-trash "$entry"
    [ -n "$DRY" ] || [ -e "$entry" ] || rm -f "$info"
  done
  [ -n "$DRY" ] || [ -z "$(find "$TRASH_STAMP" -mmin -1380 2>/dev/null)" ] || return 0
  [ -d "$trash/files" ] && command -v hardlink >/dev/null 2>&1 || return 0
  [ -n "$DRY" ] && { log "unirei i file uguali del Cestino di Topics"; return 0; }
  before=$(df -BM --output=avail / | awk 'NR==2{print $1+0}')
  hardlink -o -t "$trash/files" >/dev/null 2>&1
  after=$(df -BM --output=avail / | awk 'NR==2{print $1+0}')
  [ "$after" -gt "$before" ] && { BASIN[topics-trash]=$(( ${BASIN[topics-trash]:-0} + after - before )); FREED=$((FREED + after - before)); }
  log "Cestino di Topics: file uguali uniti, liberati $(( after - before )) MB"
  touch "$TRASH_STAMP"
}

# _temp and checkouts of the runners with no job
runner_temp() {
  local r t
  for r in $(runner_dirs); do runner_idle "$r" || continue
    for t in "$r"/_work/_temp/*; do [ -e "$t" ] && idle_min "$t" 120 && drop runner-temp "$t" runner_idle "$r"; done
  done
}
runner_work() {
  local r w
  for r in $(runner_dirs); do
    for w in "$r"/_work/*/; do w=${w%/}; case "$w" in */_temp|*/_actions|*/_tool) continue ;; esac
      runner_idle "$r" && drop runner-work "$w" runner_idle "$r"
    done
  done
}

# The test sources the functions above and runs them on a fake tree.
[ -n "${NODE_DISK_LIB:-}" ] && return 0 2>/dev/null

BEFORE=$(free_pct)
# --- sempre ---
cargo_emergency  # first: the only rule that cannot wait for the slow ones
docker_basin
offload_copies 7
preview_copies 7
empty_bins 2880
runner_temp
playwright_old
caches "${CACHE_CAP_GB:-4}"
cargo_targets "${TARGET_CAP_GB:-10}" $(( ${TARGET_IDLE_H:-24} * 60 ))
test_scratch
job_tmp
stray_builds
ci_docker_cache
runner_diag
runner_dedup
topics_trash

# --- sotto soglia: fino all'obiettivo, dal meno costoso ---
PRESSURE=0
if [ "$(free_pct)" -lt "$THRESHOLD" ]; then
  PRESSURE=1; log "sotto il ${THRESHOLD}% libero ($(free_pct)%): pulizia fino al ${TARGET}%"
  ok_now || offload_pressure
  ok_now || preview_copies 1
  ok_now || empty_bins 120
  ok_now || for d in /var/tmp/zeno-e2e-*; do [ -d "$d" ] && idle_min "$d" 1440 1 && drop e2e-stack "$d"; done
  ok_now || cargo_targets "${TARGET_CAP_GB:-10}" 180
  ok_now || STRAY_IDLE_MIN=180 stray_builds
  ok_now || caches 0
  ok_now || for w in "$TOPICS_HOME"/.topics/worktrees/*/*/node_modules; do [ -d "$w" ] && idle_min "$(dirname "$w")" 10080 1 && drop worktree-moduli "$w"; done
  ok_now || runner_work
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
