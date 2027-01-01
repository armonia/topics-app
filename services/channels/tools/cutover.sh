#!/bin/sh
# Il nostro al posto di OpenClaw (taglio del 03/11; la preparazione e il taglio stanno nel tag `taglio-03-11`).
#   cutover.sh install    binario nuovo in servizio, nomi della riga di comando, servizio riavviato a turni fermi
#   cutover.sh indietro F un binario di prima (es. jarvis-channels.prima-voce) al posto di quello in servizio
#   cutover.sh rollback   il nostro fermo, OpenClaw di nuovo acceso
#   cutover.sh pack [--stop] F   tutto lo stato in un archivio (database copiati a caldo, niente segreti). Con --stop è
#                         il passaggio: prima il servizio si ferma e non riparte (marca `handoff-out`), poi si copia
#   cutover.sh unpack F   su un'altra macchina (anche di un altro sistema): stato al suo posto, impronte verificate, poi
#                         servizio acceso (dopo `cargo build --release`)
#                         Prima di estrarre rifiuta (exit 1, niente cambiato): un'unità di SISTEMA jarvis-channels.service non
#                         mascherata o accesa (su Linux la strada è una sola, l'unità utente), un segreto `keychain:` della
#                         configurazione dell'archivio che manca, un binario più vecchio dei sorgenti.
#                         JC_NO_SERVICE=1: non avvia il servizio (poi `install`); JC_TOPICS_URL=URL: scrive "topics" in
#                         engine.json prima dell'avvio; channels.whatsapp.store fuori dalla cartella dati si riscrive qui.
#                         Il RITORNO (stato di un nodo sulla macchina che aveva ceduto): JC_UNPACK_OVER="motivo" con
#                         `handoff-out` presente: ferma il servizio, sposta lo stato di prima in prima-<epoca>/, ruolo tutti
# pack and unpack also move what the main jobs use outside this folder, listed in docs/principale-manifest.txt (repos
# as git bundles, untracked files, state, credentials; tools and secrets checked on the node). pack --stop refuses
# before stopping anything when a script lacks a marker of the manifest or a job it names is on the wrong host.
# JC_MANIFEST names another manifest; JC_PACK_NO_MANIFEST="reason" packs only this folder (tests of the folder alone);
# JC_PACK_NO_REPOS="reason" leaves repos/ out (the machine that receives keeps its own checkouts: the way back)
#   cutover.sh role R [--since T] [--before R2] [--epoch N]   writes this machine's role for the scheduler (host-role:
#                         principale | mac | tutti; re-read before every job, no restart). Epoch defaults to current+1
#   cutover.sh mac-role   after `pack --stop` on the Mac: role `mac` from the handoff instant, then the service starts
#                         again with ONLY the scheduler (no channel: they are on the main node). Refuses an old binary.
#                         Job messages go to the main node through JARVIS_RELAY_CMD (JC_RELAY_CMD, else service.env,
#                         else the previous plist); without it they stay queued here, and it says so. Safe to run again
# A machine that handed over keeps `handoff-out` for good: install there puts the binary in place and starts nothing
# until the machine is `mac`; going back to the main role is the handoff in reverse, never a restart.
# Order of a cutover (docs/nodo-principale-cron-e-gateway.md): binary first, then data. New binary on both machines;
# on the Mac `pack --stop F` (migrates jobs.json into the archive); on the server `unpack F` (role principale from the
# handoff instant); on the Mac `mac-role`.
# Stesso script su macOS (launchd) e Linux (systemd utente): il sistema si rileva con uname, `JC_OS` lo forza (prove).
# Due dispositivi WhatsApp insieme sono vietati: il passaggio ferma prima e accende dopo, mai il contrario.
set -eu
REPO=$(cd "$(dirname "$0")/.." && pwd)
OS=${JC_OS:-$(uname -s)}
LABEL=com.jarvis.channels
UNIT_NAME=jarvis-channels.service
if [ "$OS" = Darwin ]; then
  HOME_C="$HOME/Library/Application Support/jarvis-channels"
  PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
  # dove stanno i collegamenti per gli script (Homebrew); i test del taglio lo puntano a una cartella loro, mai al vero
  BREW_BIN=${JC_BREW_BIN:-/opt/homebrew/bin}
else
  HOME_C=${JARVIS_CHANNELS_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/jarvis-channels}
  UNIT="$HOME/.config/systemd/user/$UNIT_NAME"
  BREW_BIN=${JC_BREW_BIN:-$HOME/.local/bin}
fi
BIN="$HOME_C/jarvis-channels"
# Hand-settled hosts for the migration ({id: {"host", "host_reason"}}): this machine's own list, kept in its data
# folder because job ids belong to one installation. JC_MIGRATE_OVERRIDES wins when set. `pack` creates the machine's
# copy from docs/cron-host-overrides.json of the jarvis checkout when it is missing.
[ -n "${JC_MIGRATE_OVERRIDES:-}" ] || [ ! -f "$HOME_C/cron-host-overrides.json" ] || JC_MIGRATE_OVERRIDES="$HOME_C/cron-host-overrides.json"
# the jarvis checkout holding docs/ of the manifest: two folders above this repo (JC_MANIFEST overrides)
JARVIS_ROOT=$(cd "$REPO/../.." 2>/dev/null && pwd || true)
MANIFEST=${JC_MANIFEST:-$JARVIS_ROOT/docs/principale-manifest.txt}
MANI_PY=${JC_MANIFEST_PY:-$REPO/scripts/principale-manifest.py}
# where pack reads the secrets a `keyfile` line moves (Keychain on macOS, the secrets folder elsewhere); the tests point
# it at a fixture folder (JC_MANIFEST_SECRETS_OS=Linux), never at the real Keychain
SEC_OS=${JC_MANIFEST_SECRETS_OS:-$OS}
SEC_DIR=${JC_SECRETS_DIR:-$HOME_C/secrets}
# la sonda dell'unità di SISTEMA (senza --user) passa da un comando a parte: i test lo puntano a un finto che non scrive nel
# log del servizio (quello di `systemctl --user`)
SYSTEMCTL_SYSTEM=${JC_SYSTEMCTL_SYSTEM:-systemctl}
# 0 when this pack carries the manifest; refuses (exit 1) when it should and cannot: a missing manifest is not "nothing"
use_manifest() {
  if [ -n "${JC_PACK_NO_MANIFEST:-}" ]; then echo "manifest non usato: $JC_PACK_NO_MANIFEST" >&2; return 1; fi
  [ -f "$MANIFEST" ] || { echo "manca il manifest dei job principali ($MANIFEST): niente cambiato. Solo per provare questa cartella: JC_PACK_NO_MANIFEST=\"motivo\"" >&2; exit 1; }
  return 0
}
# Il servizio, uguale per i due sistemi: svc_pid (vuoto se fermo) · svc_restart · svc_stop (non riparte da solo)
svc_pid() {
  if [ "$OS" = Darwin ]; then launchctl list | awk -v l="$LABEL" '$3 == l && $1 ~ /^[0-9]+$/ {print $1}'
  else p=$(systemctl --user show -p MainPID --value "$UNIT_NAME" 2>/dev/null || true); [ -n "$p" ] && [ "$p" != 0 ] && echo "$p"; fi
  return 0
}
svc_restart() {
  if [ "$OS" = Darwin ]; then
    launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null || true
    launchctl kickstart -k "gui/$(id -u)/$LABEL"
  else systemctl --user daemon-reload && systemctl --user enable "$UNIT_NAME" >/dev/null 2>&1 && systemctl --user restart "$UNIT_NAME"; fi
}
svc_stop() {
  if [ "$OS" = Darwin ]; then
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    [ -f "$PLIST" ] && mv "$PLIST" "$PLIST.disabled"
  else systemctl --user disable --now "$UNIT_NAME" 2>/dev/null || true; fi
  return 0
}
# 0 when an instance still holds the data folder: instance.lock carries the pid of the holder (the kernel drops the flock
# itself when it dies, so a dead pid means a free folder)
lock_held() {
  [ -s "$HOME_C/instance.lock" ] || return 1
  lp=$(tr -d ' \n' < "$HOME_C/instance.lock")
  case "$lp" in ''|*[!0-9]*) return 1 ;; esac
  kill -0 "$lp" 2>/dev/null
}
# a user unit stops at logout unless the user lingers: with the origin off, the service must outlive the ssh session
ensure_linger() {
  [ "$OS" = Darwin ] && return 0
  [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || true)" = yes ] && return 0
  loginctl enable-linger "$(id -un)" || { echo "loginctl enable-linger fallito: senza, il servizio si ferma alla chiusura della sessione. Niente cambiato" >&2; return 1; }
}
# impronta SHA-256 di un file, senza dipendere da quale dei due comandi c'è
sum_of() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
# la definizione del servizio di questa macchina, se manca: la fa lei, quella di un altro sistema non viaggia.
# Le variabili del servizio (indirizzi, non segreti) viaggiano in service.env, una CHIAVE=valore per riga
# Variables never carried over from an earlier definition: PATH, JARVIS_CHANNELS_HOME and HOME are rebuilt for this
# machine, JARVIS_HOST_ROLE would win over host-role. An archive also leaves out JARVIS_RELAY_CMD: it names the main
# node as seen from this machine, and on the main node it would forward every message to itself
NO_CARRY="PATH JARVIS_CHANNELS_HOME HOME JARVIS_HOST_ROLE"
# and TOPICS_PRIMARY_LEASE_MACHINE_ID: it names THIS machine in the primary lease (src/primary_lease.rs). Carried over,
# the other machine would read the lease as this one, and two services with the same id both send. Unpack keeps the id
# the target already had
NO_TRAVEL="$NO_CARRY JARVIS_RELAY_CMD TOPICS_PRIMARY_LEASE_MACHINE_ID"
# The previous launchd definition: the live plist, else the one `pack --stop` (or rollback) moved aside
prev_plist() { for p in "$PLIST" "$PLIST.disabled"; do [ -f "$p" ] && { echo "$p"; return 0; }; done; return 0; }
write_service_def() { # [force [relay]]: force rewrites an existing definition; relay (validated JSON) sets JARVIS_RELAY_CMD
  mkdir -p "$(dirname "$([ "$OS" = Darwin ] && echo "$PLIST" || echo "$UNIT")")"
  if [ "$OS" = Darwin ]; then
    [ -f "$PLIST" ] && [ -z "${1:-}" ] && return 0
    # Rebuilt with plistlib (values XML-escaped) from the variables of the previous plist, then service.env, then the
    # relay: a Mac that went through `pack --stop` has no service.env, and its addresses live only in the old plist
    python3 - "$PLIST.tmp" "$(prev_plist)" "$HOME_C/service.env" "${2:-}" "$HOME_C" "$HOME" "$LABEL" "$BIN" "$NO_CARRY${JC_DROP_RELAY:+ JARVIS_RELAY_CMD GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND}" <<'PY' || { rm -f "$PLIST.tmp"; echo "definizione del servizio non scritta: niente riavvio" >&2; return 1; }
import plistlib, sys
out, prev, envf, relay, home_c, home, label, binp, no_carry = sys.argv[1:10]
skip = set(no_carry.split())
env = {}
if prev:
    try:
        old = plistlib.load(open(prev, "rb")).get("EnvironmentVariables", {})
    except Exception as e:
        sys.exit(f"plist di prima illeggibile: {e}")
    env.update({k: str(v) for k, v in old.items() if k not in skip})
try:
    for line in open(envf):
        k, sep, v = line.rstrip("\n").partition("=")
        k, v = k.strip(), v.strip()
        if sep and k and not k.startswith("#") and k not in skip:
            if len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"":
                v = v[1:-1]
            env[k] = v
except FileNotFoundError:
    pass
if relay:
    env["JARVIS_RELAY_CMD"] = relay
env["JARVIS_CHANNELS_HOME"] = home_c
env["PATH"] = f"{home_c}:{home}/bin:{home}/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
plist = {"EnvironmentVariables": env, "KeepAlive": True, "Label": label, "ProgramArguments": [binp, "run"],
         "RunAtLoad": True, "StandardErrorPath": f"{home_c}/process.log", "StandardOutPath": f"{home_c}/process.log",
         "ThrottleInterval": 10}
with open(out, "wb") as f:
    plistlib.dump(plist, f)
PY
    mv "$PLIST.tmp" "$PLIST"
  else
    [ -f "$UNIT" ] && return 0
    {
      printf '[Unit]\nDescription=jarvis-channels\nAfter=network-online.target\n\n[Service]\n'
      printf 'Environment=JARVIS_CHANNELS_HOME=%s\nEnvironment=PATH=%s:%s/bin:%s/.local/bin:%s/.cargo/bin:/usr/local/bin:/usr/bin:/bin\n' "$HOME_C" "$HOME_C" "$HOME" "$HOME" "$HOME"
      printf 'EnvironmentFile=-%s/service.env\nExecStart=%s run\nRestart=always\nRestartSec=10\n# only the main process dies on stop or restart: detached rounds (cron commands, walled turns) live in the same cgroup\nKillMode=process\n# 75: un altro servizio usa gia la cartella, riprovare non serve\nRestartPreventExitStatus=75\n\n[Install]\nWantedBy=default.target\n' "$HOME_C" "$BIN"
    } > "$UNIT"
  fi
}
OC_CLI="$BREW_BIN/openclaw"
# Copie datate del binario in servizio (jarvis-channels.prima-AAAAMMGG-OOMMSS), per poter tornare indietro: al più 3, e
# nessuna nuova se il binario in servizio è uguale all'ultima (ogni giro ne lasciava una da 12 MB). Un nome fatto a mano
# (.prima-voce) non è una copia del taglio e non si tocca
save_prima() {
  [ -x "$BIN" ] || return 0
  last=$(ls -1 "$BIN".prima-[0-9]*-[0-9]* 2>/dev/null | sort | tail -n 1)
  if [ -z "$last" ] || ! cmp -s "$BIN" "$last"; then
    cp -p "$BIN" "$BIN.prima-$(date +%Y%m%d-%H%M%S)"
  fi
  ls -1 "$BIN".prima-[0-9]*-[0-9]* 2>/dev/null | sort -r | tail -n +4 | while IFS= read -r vecchia; do rm -f "$vecchia"; done
}
# Firma con un certificato stabile: con la firma ad-hoc di cargo il requisito di macOS è il cdhash, che cambia a ogni
# build, e il permesso Promemoria (TCC) dato al servizio decade: il 09/11 ogni `remindctl` dei cron restava appeso sulla
# richiesta di permesso. Con identifier + certificato il permesso sopravvive alle build. Identità: JC_SIGN_ID, se no la
# prima valida del portachiavi; senza nessuna resta ad-hoc (e lo dice)
sign() {
  [ "$OS" = Darwin ] || return 0
  id=${JC_SIGN_ID:-$(security find-identity -p codesigning -v 2>/dev/null | awk '$1 ~ /^[0-9]+\)$/ {print $2; exit}')}
  if [ -z "$id" ] || [ "$id" = none ]; then echo "nessuna identità di firma: binario ad-hoc, il permesso Promemoria decade a ogni build" >&2; return 0; fi
  codesign -f -s "$id" --identifier io.jarvis.channels "$1" 2>/dev/null || { echo "firma fallita con $id: binario ad-hoc" >&2; return 0; }
}
# The scheduler's role file, written atomically. One JSON line: {"role","epoch","since","before"} (host_role.rs)
role_epoch() { sed -n 's/.*"epoch":\([0-9][0-9]*\).*/\1/p' "$HOME_C/host-role" 2>/dev/null | head -1; }
# the role named in host-role (JSON or a bare word), empty without a file
role_name() {
  [ -f "$HOME_C/host-role" ] || return 0
  r=$(sed -n 's/.*"role" *: *"\([a-z]*\)".*/\1/p' "$HOME_C/host-role" | head -1)
  [ -n "$r" ] || r=$(tr -d ' \n' < "$HOME_C/host-role")
  echo "$r"
}
# host-role-floor: the lowest epoch this machine accepts (an old host-role put back is refused). Written only here.
# Prints 0 without a file; fails on a file that does not parse (the service then stays closed: never guess it)
floor_of() {
  [ -e "$HOME_C/host-role-floor" ] || { echo 0; return 0; }
  f=$(tr -d ' \n' < "$HOME_C/host-role-floor")
  case "$f" in ''|*[!0-9]*) echo "host-role-floor illeggibile: $f" >&2; return 1 ;; esac
  echo "$f"
}
write_floor() { mkdir -p "$HOME_C" && echo "$1" > "$HOME_C/host-role-floor.tmp" && mv "$HOME_C/host-role-floor.tmp" "$HOME_C/host-role-floor"; }
max() { if [ "$1" -gt "$2" ]; then echo "$1"; else echo "$2"; fi; }
write_role() { # role since before epoch
  case "$1" in principale|mac|tutti) ;; *) echo "ruolo sconosciuto: $1 (principale, mac, tutti)" >&2; return 2 ;; esac
  case "${3:-}" in ''|principale|mac|tutti) ;; *) echo "before sconosciuto: $3" >&2; return 2 ;; esac
  case "$4" in ''|*[!0-9]*) echo "epoca non valida: $4" >&2; return 2 ;; esac
  # the floor goes up first, then the role: a crash in between leaves a role the floor refuses (closed), never the reverse
  fl=$(floor_of) || return 1
  [ "$4" -ge "$fl" ] || { echo "epoca $4 sotto il minimo di questa macchina ($fl, host-role-floor): ruolo non scritto" >&2; return 1; }
  write_floor "$(max "$fl" "$4")"
  line="{\"role\":\"$1\",\"epoch\":$4"
  [ -z "$2" ] || line="$line,\"since\":\"$2\""
  [ -z "${3:-}" ] || line="$line,\"before\":\"$3\""
  mkdir -p "$HOME_C" && printf '%s}\n' "$line" > "$HOME_C/host-role.tmp" && mv "$HOME_C/host-role.tmp" "$HOME_C/host-role"
  echo "ruolo: $(cat "$HOME_C/host-role")"
}
# a binary knows roles (`host-role` subcommand): an old one would open every channel whatever the file says
knows_roles() { [ -x "$1" ] && "$1" host-role >/dev/null 2>&1; }
binary_knows_roles() { knows_roles "$BIN"; }
# 0 when binary $1, reading this folder as the service would (no JARVIS_HOST_ROLE), runs as `mac` with no channel
runs_as_mac() {
  o=$(JARVIS_CHANNELS_HOME="$HOME_C" env -u JARVIS_HOST_ROLE "$1" host-role 2>/dev/null) || return 1
  case "$o" in *'"role":"mac"'*) ;; *) return 1 ;; esac
  case "$o" in *'"channels":false'*) return 0 ;; esac
  return 1
}
# this machine opens no channel on purpose: it handed its state over, or it is the `mac` of a pair
no_channels_here() { [ -e "$HOME_C/handoff-out" ] || [ "$(role_name)" = mac ]; }
# The relay of the examples. A non-interactive ssh does not read the login profile, so ~/.local/bin (where install puts
# the `jarvis-channels` link on Linux) is not on its PATH: the path is given relative to the remote home, where ssh runs
RELAY_EXAMPLE='["ssh","<nodo principale>",".local/bin/jarvis-channels","send-to"]'
# The way back to the main role is the handoff in reverse, never a restart here: said by every refusal below
REVERSE="Per riprendere qui il ruolo principale: passaggio inverso (sulla macchina principale pack --stop F, qui unpack F in una cartella dati vuota)"
# The relay of a `mac` machine (JARVIS_RELAY_CMD): from JC_RELAY_CMD of the caller, else service.env, else the previous
# plist. Validated as a non-empty JSON array of non-empty strings and printed compact; never executed. Empty: none set
relay_pick() {
  python3 - "${JC_RELAY_CMD:-}" "$HOME_C/service.env" "$(if [ "$OS" = Darwin ]; then prev_plist; fi)" <<'PY'
import json, plistlib, sys
cands = [("JC_RELAY_CMD", sys.argv[1])]
try:
    for line in open(sys.argv[2]):
        k, sep, v = line.rstrip("\n").partition("=")
        v = v.strip()
        if sep and k.strip() == "JARVIS_RELAY_CMD":
            if len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"":
                v = v[1:-1]
            cands.append(("service.env", v))
except FileNotFoundError:
    pass
for p in [a for a in sys.argv[3:] if a]:
    try:
        env = plistlib.load(open(p, "rb")).get("EnvironmentVariables", {})
    except Exception:
        continue
    if "JARVIS_RELAY_CMD" in env:
        cands.append(("plist di prima", str(env["JARVIS_RELAY_CMD"])))
example = '["ssh","<nodo principale>",".local/bin/jarvis-channels","send-to"]'
src, raw = next(((s, v) for s, v in cands if v.strip()), (None, ""))
if not raw:
    sys.exit(0)
try:
    cmd = json.loads(raw)
except ValueError:
    sys.exit(f"JARVIS_RELAY_CMD ({src}) non è JSON: serve un array, es. {example}")
if not (isinstance(cmd, list) and cmd and all(isinstance(x, str) and x.strip() for x in cmd)):
    sys.exit(f"JARVIS_RELAY_CMD ({src}) deve essere un array JSON di stringhe non vuote")
# a quote or a control character would break the service definition it is written into
if any("'" in x or any(ord(c) < 32 for c in x) for x in cmd):
    sys.exit(f"JARVIS_RELAY_CMD ({src}): niente apici né caratteri di controllo")
print(json.dumps(cmd, separators=(",", ":")))
PY
}
# KEY=VALUE in service.env, replacing an earlier line of the same key; written atomically, 0600
set_service_env() {
  f="$HOME_C/service.env"
  { [ ! -f "$f" ] || grep -v "^$1=" "$f" || true; printf '%s=%s\n' "$1" "$2"; } > "$f.tmp" && chmod 600 "$f.tmp" && mv "$f.tmp" "$f"
}
# The guard in front of gws on the main node (tools/gws-guard): placed by unpack as this link
GWS_GUARD_AT="$HOME/.local/bin/gws"
is_gws_guard() { [ -L "$1" ] && [ "$(basename "$(readlink "$1")")" = gws-guard ]; }
# Su Linux la strada è una sola: l'unità UTENTE (systemctl --user). Un'unità di SISTEMA con lo stesso nome non mascherata
# o accesa aprirebbe WhatsApp una seconda volta sullo stesso account (28/11: c'era, disabilitata e senza ruoli): si rifiuta
# PRIMA di toccare qualsiasi cosa. Vuoto/masked/masked-runtime/not-found = non c'è
system_unit_check() {
  [ "$OS" != Darwin ] || return 0
  st=$($SYSTEMCTL_SYSTEM is-enabled "$UNIT_NAME" 2>/dev/null || true)
  act=$($SYSTEMCTL_SYSTEM is-active "$UNIT_NAME" 2>/dev/null || true)
  case "$st" in ''|masked|masked-runtime|not-found) [ "$act" != active ] && return 0 ;; esac
  echo "c'è un'unità di SISTEMA $UNIT_NAME (stato: ${st:-sconosciuto}, ${act:-non attiva}): su Linux la strada è una sola, l'unità utente. Con quella accesa o abilitabile WhatsApp si aprirebbe due volte. Niente cambiato. Prima: systemctl stop $UNIT_NAME; systemctl mask $UNIT_NAME (se il file sta in /etc/systemd/system, spostalo prima: mask lo rifiuta)" >&2
  return 1
}
# il binario $1 esiste e nessun sorgente è più nuovo: install non compila, e un binario di ore prima rimesso in servizio
# diceva «installato» (16/11). Lo stesso controllo lo fa unpack PRIMA di estrarre: dopo, lo stato sarebbe già al suo posto
fresh_check() {
  [ -e "$1" ] || { echo "manca $1: prima cargo build --release" >&2; return 1; }
  newer=$(find "$REPO/src" "$REPO/Cargo.toml" -newer "$1" -type f 2>/dev/null | head -1)
  [ -z "$newer" ] || { echo "$newer è più nuovo del binario: prima cargo build --release" >&2; return 1; }
}
case "${1:-}" in
install|installa)
  system_unit_check || exit 1
  # JC_NEW: binario compilato altrove (tools/publish.sh lo fa da una copia pulita di un commit)
  # Senza JC_NEW il binario verrebbe dalla cartella di lavoro, con dentro anche lavoro non committato (20/11): si rifiuta,
  # salvo override esplicito e motivato (JC_DA_CARTELLA="perché"). La via normale è tools/publish.sh.
  if [ -z "${JC_NEW:-}" ] && [ -z "${JC_DA_CARTELLA:-}" ]; then
    echo "install dalla cartella di lavoro rifiutato: usa tools/publish.sh [commit] (compila un commit pulito). Override: JC_DA_CARTELLA=\"motivo\"" >&2; exit 1
  fi
  NEW=${JC_NEW:-${CARGO_TARGET_DIR:-$REPO/target}/release/jarvis-channels}
  # install non compila: senza `cargo build --release` prima, rimetteva in servizio il binario di ore prima e diceva
  # «installato» (16/11, fix dei gruppi Discord dato per installato e non lo era). Un sorgente più nuovo del binario ferma tutto
  fresh_check "$NEW" || exit 1
  # gli accessori si controllano prima del cambio: un cp che fallisce dopo il mv lasciava binario nuovo su disco e vecchio in memoria
  for f in wall.mjs bridge.mjs quadra.mjs egress.mjs guest-policy.mjs broker.mjs run-client.mjs guest-paths.py; do [ -r "$REPO/tools/$f" ] || { echo "manca $REPO/tools/$f: niente cambiato" >&2; exit 1; }; done
  # the wall's own test on the sources about to go into service (16/12). CI runs on Linux, without sandbox-exec, so a
  # cure of the wall removed in a pull request would reach service with every check green; the install always runs on
  # the Mac, and a red test stops it here, before anything changes. On Linux there is no Seatbelt wall to test.
  if [ "$OS" = Darwin ]; then
    [ -r "$REPO/tools/wall.test.mjs" ] || { echo "manca $REPO/tools/wall.test.mjs: niente cambiato" >&2; exit 1; }
    NODE=$(command -v node 2>/dev/null || echo /opt/homebrew/bin/node)
    [ -x "$NODE" ] || { echo "node non trovato: il test del muro non gira, niente cambiato" >&2; exit 1; }
    WALL_LOG=$(mktemp "${TMPDIR:-/tmp}/jc-wall-test.XXXXXX")
    echo "test del muro (tools/wall.test.mjs)…" >&2
    if ! (cd "$REPO/tools" && "$NODE" --test --test-timeout=180000 wall.test.mjs) > "$WALL_LOG" 2>&1; then
      tail -n 30 "$WALL_LOG" >&2
      echo "test del muro rosso (uscita intera in $WALL_LOG): niente cambiato" >&2; exit 1
    fi
    rm -f "$WALL_LOG"
  fi
  # on a machine that opens no channel on purpose (handed over, or `mac`) a binary that does not know roles would open
  # them all, whatever host-role says: refused before anything changes
  if no_channels_here && ! knows_roles "$NEW"; then
    echo "il binario nuovo non conosce i ruoli: su questa macchina (passaggio fatto o ruolo mac) aprirebbe tutti i canali. Niente cambiato" >&2; exit 1
  fi
  # A machine that handed its state over (handoff-out, kept for good) gets the binary but no restart: the channels live
  # on the other machine, and a second WhatsApp device on the same account is forbidden. Only once it is `mac` (written
  # by mac-role, read by the new binary itself) does its service start again, with the scheduler only
  START=1
  if [ -e "$HOME_C/handoff-out" ] && ! { [ "$(role_name)" = mac ] && runs_as_mac "$NEW"; }; then START=; fi
  # quello in servizio resta come copia datata: senza, dopo `install` non si poteva più tornare a quello di oggi (09/11)
  mkdir -p "$HOME_C"
  cmp -s "$BIN" "$NEW" || save_prima
  cp "$NEW" "$BIN.nuovo"
  sign "$BIN.nuovo"
  # un binario in servizio che non stacca i giri (prima di `detach-run`) uccide al riavvio i figli del suo gruppo: un cron
  # a comando ripartirebbe da capo (mail e chiamate doppie), un turno nel muro con --resume. Si aspetta un momento quieto,
  # al più 15 minuti, e il cambio va subito dopo; se non arriva non si cambia niente. Fra due binari che staccano non serve
  # senza binario in servizio (macchina nuova, `unpack`) non c'è niente da aspettare
  if [ -e "$BIN" ] && ! LC_ALL=C /usr/bin/grep -aq 'detach-run' "$BIN" 2>/dev/null; then
    PID=$(svc_pid)
    "$BIN.nuovo" quieto --aspetta 900 ${PID:+--gruppo "$PID"} || { rm -f "$BIN.nuovo"; echo "nessun momento quieto in 15 minuti: niente cambiato"; exit 1; }
  fi
  # lingering keeps a service alive past logout: only for a service that is going to run
  [ -z "$START" ] || ensure_linger || { rm -f "$BIN.nuovo"; exit 1; }
  # the groups' wall (hook and bridge of Claude Code) sits in $HOME_C/tools, a folder that holds only the tools: claude
  # behind the wall reads the tools folder, and $HOME_C holds whatsapp.db, config.json and service.env (15/12). Copied
  # before the switch: the binary in service does not look there, the new one does from its first turn. The copies an
  # older install left next to the binary stay as they are: a return to an older binary still finds its own
  # the folders of the walled groups (`rules.groups[].paths`) from $HOME_C/guest-paths.json, written into the config in
  # service right now, never into one prepared days before (16/12: a file of the 14th lacked four rules of the 15th).
  # Generated here, after the wait for a quiet moment and before anything changes: a rule of the list that is missing,
  # or a result that changes more than the paths, stops the install with nothing changed
  PATHS_NEW=
  if [ -r "$HOME_C/guest-paths.json" ]; then
    PATHS_NEW="$HOME_C/config.json.paths"
    python3 "$REPO/tools/guest-paths.py" "$HOME_C/config.json" "$HOME_C/guest-paths.json" "$PATHS_NEW" || { rm -f "$BIN.nuovo" "$PATHS_NEW"; echo "cartelle dei gruppi (guest-paths.json) non applicabili alla config in servizio: niente cambiato" >&2; exit 1; }
    if cmp -s "$PATHS_NEW" "$HOME_C/config.json"; then rm -f "$PATHS_NEW"; PATHS_NEW=; fi
  fi
  mkdir -p "$HOME_C/tools"
  cp "$REPO/tools/wall.mjs" "$REPO/tools/bridge.mjs" "$REPO/tools/quadra.mjs" "$REPO/tools/egress.mjs" "$REPO/tools/guest-policy.mjs" "$REPO/tools/broker.mjs" "$REPO/tools/run-client.mjs" "$HOME_C/tools/"
  mv "$BIN.nuovo" "$BIN"
  # the config with the paths: the one in service stays as a dated copy (a binary of before reads either: `paths` is a
  # field it ignores)
  if [ -n "$PATHS_NEW" ]; then
    cp -p "$HOME_C/config.json" "$HOME_C/config.json.prima-paths-$(date +%Y%m%d-%H%M%S)"
    mv "$PATHS_NEW" "$HOME_C/config.json"
  fi
  # gli script chiamano `jarvis-channels …`
  mkdir -p "$BREW_BIN"
  ln -sfn "$BIN" "$BREW_BIN/jarvis-channels"
  # `jc` è il nome corto dei prompt (06/11): nel PATH di Homebrew e accanto al binario, che il motore mette in testa al PATH
  ln -sfn "$BIN" "$BREW_BIN/jc"
  ln -sfn "$BIN" "$HOME_C/jc"
  ln -sfn "$BIN" "$HOME_C/openclaw"
  [ "$OS" != Darwin ] || [ "$(readlink "$OC_CLI")" = "$HOME_C/openclaw" ] || ln -sfn "$HOME_C/openclaw" "$OC_CLI"
  if [ -z "$START" ]; then
    echo "binario nuovo al suo posto, servizio NON riacceso: questa macchina ha ceduto lo stato ($HOME_C/handoff-out), i canali sono sull'altra. Passo dopo: $0 mac-role (qui solo lo scheduler dei suoi job). $REVERSE" >&2
    echo "installato senza riavvio: $("$BIN" --version)"
    exit 0
  fi
  # gli avvisi che il binario nuovo dà già prima del riavvio sono dello stato (un messaggio arrivato senza ricevuta, un
  # lavoro in ritardo), non del binario: dopo il riavvio contano solo quelli in più. Il 02/12 un messaggio arrivato ma
  # senza ricevuta ha rimandato indietro un binario sano. JC_HEALTH_BASE_CMD fa la stessa cosa nei test
  BASE_OUT=
  # (con `set -e` una salute che esce 1 fermerebbe l'install: qui l'uscita conta solo come testo)
  if [ -n "${JC_HEALTH_BASE_CMD:-}" ]; then BASE_OUT=$(sh -c "$JC_HEALTH_BASE_CMD" 2>&1) || true
  elif [ -z "${JC_HEALTH_CMD:-}" ]; then BASE_OUT=$("$BIN" health 2>&1) || true; fi
  # fra due binari che staccano niente attesa: i giri staccati vivono, il servizio nuovo si riaggancia; i turni su Topics
  # ripartono con la stessa chiave; ciò che è già in coda non riparte (chiave di consegna, id di consegna)
  write_service_def
  svc_restart
  # JC_HEALTH_CMD sostituisce il controllo di salute solo nei test (il servizio vero non c'è); in servizio resta `$BIN health`.
  # L'uscita si tiene in HEALTH_OUT: serve a distinguere «non parte» da «WhatsApp lento». JC_HEALTH_STEP è il passo fra due
  # controlli (2 secondi; solo i test lo accorciano)
  HEALTH_OUT=
  servizio_in_salute() {
    if [ -n "${JC_HEALTH_CMD:-}" ]; then HEALTH_OUT=$(sh -c "$JC_HEALTH_CMD" 2>&1); else HEALTH_OUT=$("$BIN" health 2>&1); fi
  }
  # una riga per avviso: «⚠️ Canali: a; b» → a, b
  avvisi() { printf '%s\n' "$1" | sed 's/^[^:]*: //' | tr ';' '\n' | sed 's/^ *//; s/ *$//' | grep -v '^$'; }
  # A count that moves is the same warning: on 31/12 «1 turni fermi» read «2 turni fermi» after the restart, and a sound
  # binary was being sent back.
  without_numbers() { sed 's/[0-9][0-9]*/N/g'; }
  # gli avvisi di adesso che prima del riavvio non c'erano
  avvisi_nuovi() { avvisi "$HEALTH_OUT" | while IFS= read -r a; do avvisi "$BASE_OUT" | without_numbers | grep -qxF -- "$(printf '%s\n' "$a" | without_numbers)" || printf '%s\n' "$a"; done; }
  gia=
  # kickstart non aspetta e --version legge il file, non il processo: si controlla che il servizio sia ripartito davvero
  ok=; steady=0; prev=
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    sleep "${JC_HEALTH_STEP:-2}"
    pid=$(svc_pid)
    # un processo che resta lo stesso da un controllo all'altro è stabile; uno che cambia sta cadendo e ripartendo
    if [ -n "$pid" ] && [ "$pid" = "$prev" ]; then steady=$((steady + 1)); else steady=0; fi
    prev=$pid
    if [ -n "$pid" ] && servizio_in_salute; then ok=1; break; fi
    # stabile e con i soli avvisi che c'erano già prima del riavvio: il binario è sano
    if [ -n "$pid" ] && [ "$steady" -ge 3 ] && [ -n "$BASE_OUT" ] && [ -z "$(avvisi_nuovi)" ]; then ok=1; gia=$HEALTH_OUT; break; fi
  done
  if [ -z "$ok" ]; then
    # WhatsApp lento non è un binario rotto: il processo c'è ed è stabile e `health` si lamenta solo della sessione di
    # WhatsApp (nessun altro problema nella riga). Rientrare toglierebbe un binario buono per un collegamento che arriva
    # da solo; lo si dice e basta
    only_wa=
    case "$HEALTH_OUT" in
      *"WhatsApp scollegato"*) only_wa=1; case "$HEALTH_OUT" in *";"*) only_wa= ;; esac ;;
    esac
    if [ -n "$prev" ] && [ "$steady" -ge 3 ] && [ -n "$only_wa" ]; then
      echo "installato: $("$BIN" --version). Attenzione: WhatsApp non è ancora collegato (il processo è stabile, di solito arriva da solo): niente rientro" >&2
      exit 0
    fi
    # il binario nuovo non è in salute: si rimette da soli quello di prima. Senza copia (macchina nuova) o con la copia
    # uguale al binario in servizio non c'è dove tornare
    prima=$(ls -1 "$BIN".prima-[0-9]*-[0-9]* 2>/dev/null | sort | tail -n 1)
    if [ -z "$prima" ]; then
      echo "ATTENZIONE: il servizio non risulta in salute dopo il riavvio e non c'è nessuna copia di prima a cui tornare" >&2; exit 1
    fi
    if cmp -s "$BIN" "$prima"; then
      echo "ATTENZIONE: il servizio non risulta in salute dopo il riavvio, ma la copia di prima è uguale al binario in servizio: tornare non cambia niente" >&2; exit 1
    fi
    echo "ATTENZIONE: il servizio non risulta in salute dopo il riavvio: torno alla copia di prima ($prima). Avvisi nuovi: $(avvisi_nuovi | tr '\n' ';')" >&2
    # JC_ROLLBACK_AUTO: il binario rotto non va salvato come ultima copia (il prossimo rientro sceglierebbe lui) e, se non
    # riesce nemmeno ad avviarsi, non c'è nessun giro suo da aspettare
    if JC_ROLLBACK_AUTO=1 sh "$0" indietro "$prima"; then
      echo "rientrato alla copia di prima: $prima. Il binario nuovo non era in salute: niente installato" >&2
    else
      echo "ATTENZIONE: rientro fallito: il servizio resta col binario nuovo. A mano: $0 indietro $prima" >&2
    fi
    exit 1
  fi
  [ -z "$gia" ] || echo "avvisi che c'erano già prima del riavvio (dello stato, non del binario): $gia" >&2
  echo "installato: $("$BIN" --version)"
  ;;
indietro|back)
  # un binario di prima non sa riagganciarsi ai giri staccati (turni nel muro, cron a comando): li rifarebbe accanto a
  # quelli vivi. Prima si lasciano finire, con i giri nuovi fermi in coda; poi il cambio, che il servizio di prima trova
  # pulito. Se dopo 10 minuti qualcuno è ancora in volo non si cambia niente (exit 1)
  OLD=${2:?binario di prima, es. "$BIN.prima-voce"}
  [ -x "$OLD" ] || { echo "non è un eseguibile: $OLD"; exit 2; }
  # on a machine with no channel on purpose a binary that does not know roles would open them all; after a handoff the
  # service comes back only as `mac` (indietro always restarts it): a second WhatsApp device is forbidden
  if no_channels_here && ! knows_roles "$OLD"; then
    echo "$OLD non conosce i ruoli: su questa macchina (passaggio fatto o ruolo mac) aprirebbe tutti i canali. Niente cambiato" >&2; exit 1
  fi
  if [ -e "$HOME_C/handoff-out" ] && ! { [ "$(role_name)" = mac ] && runs_as_mac "$OLD"; }; then
    echo "questa macchina ha ceduto lo stato ($HOME_C/handoff-out): non si riaccende. Passo dopo: $0 mac-role. $REVERSE" >&2; exit 1
  fi
  cp "$OLD" "$BIN.nuovo"
  sign "$BIN.nuovo"
  [ -n "${JC_ROLLBACK_AUTO:-}" ] || cmp -s "$BIN" "$OLD" || save_prima
  # aspetta anche i passi dopo un turno chiuso e i giri in più dei lavori, che un binario di prima non conosce.
  # Nel rientro da solo un binario che non si avvia (126/127 o un segnale) non ha giri suoi da aspettare
  "$BIN" staccati --aspetta 600 || {
    rc=$?
    if [ -n "${JC_ROLLBACK_AUTO:-}" ] && [ "$rc" -ge 126 ]; then echo "il binario in servizio non parte: niente da aspettare" >&2
    else rm -f "$BIN.nuovo"; exit 1; fi
  }
  mv "$BIN.nuovo" "$BIN"
  svc_restart
  echo "tornato a: $OLD"
  ;;
rollback|ritorno)
  [ "$OS" = Darwin ] || { echo "il ritorno a OpenClaw esiste solo su macOS" >&2; exit 2; }
  # OpenClaw opens WhatsApp too: on a machine that handed its state over that is a second device on the same account
  [ ! -e "$HOME_C/handoff-out" ] || { echo "questa macchina ha ceduto lo stato ($HOME_C/handoff-out): OpenClaw non si riaccende qui, i canali sono sull'altra. $REVERSE" >&2; exit 1; }
  # come `indietro`: nessuno riprenderebbe i giri staccati in volo
  if [ -x "$BIN" ] && ! "$BIN" staccati --aspetta 600; then
    echo "ritorno a OpenClaw fermato: qualcosa è ancora in volo, niente cambiato"
    exit 1
  fi
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  [ -f "$PLIST" ] && mv "$PLIST" "$PLIST.disabled"
  rm -f "$HOME_C/cutover-done"
  # gli script aggiornati chiamano `jarvis-channels message send …`: col nostro fermo li riceve OpenClaw, che parla la stessa lingua
  if [ -f "$HOME_C/openclaw-vero" ]; then
    ln -sfn "$(cat "$HOME_C/openclaw-vero")" "$OC_CLI"
    ln -sfn "$(cat "$HOME_C/openclaw-vero")" "$BREW_BIN/jarvis-channels"
  fi
  for l in ai.openclaw.gateway com.jarvis.openclaw-safe-update com.jarvis.oc-memwatch com.jarvis.oc-unstick com.jarvis.oc-whatsapp-heal com.jarvis.openclaw-heartbeat-watch com.jarvis.subagent-watchdog; do
    launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/$l.plist" 2>/dev/null || true
  done
  open -g -a OpenClaw 2>/dev/null || true
  echo "OpenClaw di nuovo acceso, il nostro fermo"
  ;;
role|ruolo)
  R=${2:?ruolo: principale, mac o tutti}; shift 2
  # the default epoch is above both the current role and the floor, so it is never refused
  FLOOR=$(floor_of) || exit 1
  SINCE=; BEFORE=; EPOCH=$(( $(max "$(( ${JC_EPOCH:-$(role_epoch || true)}0 / 10 ))" "$FLOOR") + 1 ))
  while [ $# -gt 0 ]; do
    case "$1" in --since) SINCE=$2; shift 2 ;; --before) BEFORE=$2; shift 2 ;; --epoch) EPOCH=$2; shift 2 ;; *) echo "opzione sconosciuta: $1" >&2; exit 2 ;; esac
  done
  # a machine that handed its state over never takes a role with channels back by hand: two WhatsApp devices
  if [ -e "$HOME_C/handoff-out" ] && [ "$R" != mac ]; then
    echo "questa macchina ha ceduto lo stato ($HOME_C/handoff-out): ruolo $R rifiutato, qui solo mac. $REVERSE" >&2; exit 1
  fi
  write_role "$R" "$SINCE" "$BEFORE" "$EPOCH"
  ;;
mac-role|ruolo-mac)
  # the Mac after it handed the main role over: only its own jobs, no channel (two WhatsApp devices are forbidden)
  [ -e "$HOME_C/handoff-out" ] || { echo "questa macchina non ha ceduto lo stato (manca handoff-out): prima pack --stop" >&2; exit 1; }
  # the remedy never restarts anything: install on a machine that handed over puts the binary in place and leaves the
  # service off (it starts again only here, as mac)
  binary_knows_roles || { echo "il binario in servizio non conosce i ruoli: aprirebbe tutti i canali. Prima il binario nuovo con tools/publish.sh (qui lo mette al suo posto e lascia il servizio spento), poi di nuovo mac-role. $REVERSE" >&2; exit 1; }
  at=$(cat "$HOME_C/handoff-at" 2>/dev/null || true)
  [ -n "$at" ] || { echo "manca handoff-at: l'istante del passaggio non è noto" >&2; exit 1; }
  # the started service must read mac from the file: an env override would win over it
  [ -z "${JARVIS_HOST_ROLE:-}" ] || { echo "JARVIS_HOST_ROLE è impostata in questo ambiente: toglila, vince sul file" >&2; exit 1; }
  # where this machine's job messages go (the main node): checked before anything changes
  RELAY=$(relay_pick) || { echo "ruolo non cambiato" >&2; exit 1; }
  # without a relay every message of the Mac's jobs would stay queued here: refused unless said on purpose
  if [ -z "$RELAY" ] && [ -z "${JC_RELAY_NONE:-}" ]; then
    echo "JARVIS_RELAY_CMD non impostata: i messaggi dei job di questa macchina resterebbero in coda qui. Ruolo non cambiato. Rilancia con JC_RELAY_CMD='$RELAY_EXAMPLE' $0 mac-role (o JC_RELAY_NONE=\"motivo\" per tenerli in coda)" >&2
    exit 1
  fi
  # the Mac's own jobs.json gets the same migration as the archive: an unmigrated job has no host, which means principale
  if [ -f "$HOME_C/jobs.json" ] && ! grep -q '"host"' "$HOME_C/jobs.json"; then
    MIG_MANI=; [ ! -f "$MANIFEST" ] || MIG_MANI=$MANIFEST
    python3 "${JC_MIGRATE:-$REPO/scripts/cron-host-migrate.py}" "$HOME_C/jobs.json" --out "$HOME_C/jobs.roles.json" ${JC_MIGRATE_OVERRIDES:+--overrides "$JC_MIGRATE_OVERRIDES"} ${MIG_MANI:+--manifest "$MIG_MANI"} >&2 || { echo "migrazione di jobs.json fallita: ruolo non cambiato" >&2; exit 1; }
    cp "$HOME_C/jobs.json" "$HOME_C/jobs.json.prima-ruoli" && mv "$HOME_C/jobs.roles.json" "$HOME_C/jobs.json"
  fi
  write_role mac "$at" principale "$(cat "$HOME_C/handoff-epoch" 2>/dev/null || echo 1)"
  # handoff-out stays for good: it is what keeps every later install, indietro or role from reopening the channels.
  # Running mac-role again is harmless and is how a relay set later gets into the service
  if [ -n "${JC_NO_SERVICE:-}" ]; then echo "servizio non riacceso (JC_NO_SERVICE)"
  else
    # systemd reads service.env shell-style: single quotes keep the JSON double quotes
    [ "$OS" = Darwin ] || [ -z "$RELAY" ] || set_service_env JARVIS_RELAY_CMD "'$RELAY'"
    write_service_def force "$RELAY"
    svc_restart
  fi
  if [ -n "$RELAY" ]; then echo "inoltro al principale: $RELAY"
  else echo "ATTENZIONE: JARVIS_RELAY_CMD non impostata ($JC_RELAY_NONE): i messaggi dei job di questa macchina restano in coda qui. Rilancia con JC_RELAY_CMD='$RELAY_EXAMPLE' $0 mac-role" >&2; fi
  echo "Mac in ruolo mac: solo lo scheduler dei suoi job, nessun canale"
  ;;
pack|impacchetta)
  # i token non viaggiano: nell'archivio ci sono solo i nomi che la configurazione chiede (keychain:servizio/uso)
  # everything this step writes (archive, copies, databases) is readable by this user only
  umask 077
  STOP=; [ "${2:-}" = --stop ] && { STOP=1; shift; }
  OUT=$(cd "$(dirname "${2:?archivio}")" && pwd)/$(basename "$2")
  MANI=; if use_manifest; then MANI=1; fi
  # the machine's copy of the hand-settled hosts, from the jarvis checkout when it has none yet
  if [ -z "${JC_MIGRATE_OVERRIDES:-}" ] && [ -f "$JARVIS_ROOT/docs/cron-host-overrides.json" ]; then
    mkdir -p "$HOME_C" && cp "$JARVIS_ROOT/docs/cron-host-overrides.json" "$HOME_C/cron-host-overrides.json"
    JC_MIGRATE_OVERRIDES="$HOME_C/cron-host-overrides.json"
    echo "override dei job copiati in $HOME_C/cron-host-overrides.json" >&2
  fi
  # the scratch copy holds credentials and keys: gone on every exit, also on an error or a signal. Made before the stop:
  # the keys are read into it while the service still runs
  T=$(mktemp -d); D="$T/jarvis-channels"; mkdir -p "$D"
  trap 'rm -rf "$T"' EXIT
  trap 'exit 130' INT TERM
  # the migration knows what the manifest carries to the node (a ~/Projects folder it lists does not pin a job to the Mac)
  MIG_MANI=; [ -z "$MANI" ] || MIG_MANI=$MANIFEST
  if [ -n "$STOP" ]; then
    # il passaggio: niente in volo, poi il servizio si ferma e non riparte; solo dopo si copia, e a copia finita questa
    # macchina resta ferma (handoff-out) finché qualcuno non la riprende di proposito
    # the migration is tried first, on a scratch copy: if it cannot run, the Mac is not stopped at all
    if [ -f "$HOME_C/jobs.json" ]; then
      pre=$(mktemp -d)
      python3 "${JC_MIGRATE:-$REPO/scripts/cron-host-migrate.py}" "$HOME_C/jobs.json" --out "$pre/check.json" ${JC_MIGRATE_OVERRIDES:+--overrides "$JC_MIGRATE_OVERRIDES"} ${MIG_MANI:+--manifest "$MIG_MANI"} >/dev/null 2>&1 \
        || { rm -rf "$pre"; echo "passaggio fermato: la migrazione di jobs.json non riesce, servizio lasciato acceso" >&2; exit 1; }
    else
      pre=$(mktemp -d); echo '[]' > "$pre/check.json"
    fi
    # the scripts of the main jobs carry their markers, every job that must follow the main node is
    # `principale` after the migration, and every required item of the manifest is on this machine: else nothing stops
    if [ -n "$MANI" ]; then
      python3 "$MANI_PY" ready --manifest "$MANIFEST" --home "$HOME" --jobs "$pre/check.json" \
        && python3 "$MANI_PY" collect --dry --manifest "$MANIFEST" --home "$HOME" --os "$SEC_OS" --secrets-dir "$SEC_DIR" \
        || { rm -rf "$pre"; echo "passaggio fermato: servizio lasciato acceso" >&2; exit 1; }
      # the keys (gws: Keychain, `security -w`) are read now, with the service on: a denied read or no session for the
      # Keychain prompt stops here, never after the stop with the Mac down and no archive. Kept in the scratch folder
      # (0600, removed by the trap), where collect finds them
      python3 "$MANI_PY" keys --manifest "$MANIFEST" --out "$D" --os "$SEC_OS" --secrets-dir "$SEC_DIR" \
        || { rm -rf "$pre"; echo "passaggio fermato: chiave non letta, servizio lasciato acceso" >&2; exit 1; }
    fi
    rm -rf "$pre"
    # the epoch of the handover is above the current role and the floor (a floor never goes down)
    FLOOR=$(floor_of) || { echo "passaggio fermato: servizio lasciato acceso" >&2; exit 1; }
    if [ -x "$BIN" ] && ! "$BIN" staccati --aspetta 600; then echo "passaggio fermato: qualcosa è ancora in volo, niente cambiato"; exit 1; fi
    svc_stop
    # the stop must be proven, not assumed: no service pid and no holder of the data folder, or nothing is copied
    [ -z "$(svc_pid)" ] || { echo "passaggio fermato: il servizio risulta ancora acceso, niente copiato" >&2; exit 1; }
    ! lock_held || { echo "passaggio fermato: un'istanza tiene ancora la cartella ($HOME_C/instance.lock), niente copiato" >&2; exit 1; }
    date +%s > "$HOME_C/handoff-out"
    # the instant the main role leaves this machine, and the epoch of the handover: both machines write their role from it
    date -u +%Y-%m-%dT%H:%M:%SZ > "$HOME_C/handoff-at"
    HE=$(( $(max "$(( $(role_epoch || true)0 / 10 ))" "$FLOOR") + 1 ))
    echo "$HE" > "$HOME_C/handoff-epoch"
    # from now on a role below the handover is refused, also an old `tutti` put back before mac-role
    write_floor "$HE"
  fi
  # cold when the origin was stopped and proven idle, hot otherwise: unpack refuses a hot archive unless declared
  if [ -n "$STOP" ]; then echo cold > "$D/archive-kind"; else echo hot > "$D/archive-kind"; fi
  sqlite3 "$HOME_C/channels.sqlite" ".backup '$D/channels.sqlite'"
  sqlite3 "$HOME_C/whatsapp.db" ".backup '$D/whatsapp.db'"
  (cd "$HOME_C" && cp -R config.json engine.json topics.json sessions.json gh.sb wall.sb media RULES.md jobs-archiviati.json voce handoff-at handoff-epoch "$D/" 2>/dev/null || true)
  # jobs.json travels migrated: every job with its host and portable paths, or the server would start the Mac's
  # backups, Reminders and phone jobs. A failed migration copies nothing.
  if [ -f "$HOME_C/jobs.json" ]; then
    MIG=${JC_MIGRATE:-$REPO/scripts/cron-host-migrate.py}
    # written outside the archive folder: the migrator refuses to write any jobs.json that sits in a `jarvis-channels` folder
    python3 "$MIG" "$HOME_C/jobs.json" --out "$T/jobs.migrated.json" ${JC_MIGRATE_OVERRIDES:+--overrides "$JC_MIGRATE_OVERRIDES"} ${MIG_MANI:+--manifest "$MIG_MANI"} >&2 || { echo "migrazione di jobs.json fallita: niente archivio" >&2; rm -rf "$T"; exit 1; }
    python3 -c 'import json,sys; j=json.load(open(sys.argv[1])); bad=[x["id"] for x in j if x.get("host") not in ("principale","mac")]; sys.exit("job senza host: %s" % bad if bad else 0)' "$T/jobs.migrated.json" || { rm -rf "$T"; exit 1; }
    mv "$T/jobs.migrated.json" "$D/jobs.json"
  fi
  # what the main jobs use outside this folder: repos as bundles, untracked files, state, credentials
  if [ -n "$MANI" ]; then
    [ -z "${JC_PACK_NO_REPOS:-}" ] || echo "senza repos/ ($JC_PACK_NO_REPOS): chi apre l'archivio tiene i suoi checkout" >&2
    python3 "$MANI_PY" collect --manifest "$MANIFEST" --home "$HOME" --out "$D" --os "$SEC_OS" --secrets-dir "$SEC_DIR" ${JC_PACK_NO_REPOS:+--no-repos} >&2 \
      || { echo "manifest dei job principali non raccolto: niente archivio${STOP:+ (questa macchina resta ferma: sistemato il manifest, di nuovo pack --stop)}" >&2; rm -rf "$T"; exit 1; }
  fi
  # le variabili del servizio: dal plist di macOS (senza PATH e cartella, che ogni macchina rifà) o dal service.env di Linux.
  # The plist is read where it is now: `pack --stop` has just moved it aside ($PLIST.disabled)
  PREV=; [ "$OS" != Darwin ] || PREV=$(prev_plist)
  if [ -n "$PREV" ]; then
    python3 - "$PREV" "$HOME" "$NO_TRAVEL" > "$D/service.env" <<'PY' || { echo "variabili del servizio non lette dal plist: niente archivio" >&2; rm -rf "$T"; exit 1; }
import plistlib, sys
env = plistlib.load(open(sys.argv[1], "rb")).get("EnvironmentVariables", {})
skip = set(sys.argv[3].split())
for k, v in sorted(env.items()):
    if k not in skip:
        print(f"{k}={v}".replace(sys.argv[2], "@HOME@"))
PY
  elif [ -f "$HOME_C/service.env" ]; then
    sed "s|$HOME|@HOME@|g" "$HOME_C/service.env" | grep -Ev "^($(echo "$NO_TRAVEL" | tr ' ' '|'))=" > "$D/service.env" || true
  fi
  # le impronte: chi apre l'archivio verifica che ogni file sia arrivato com'è partito
  (cd "$D" && find . -type f ! -name MANIFEST | sort | while IFS= read -r f; do printf '%s  %s\n' "$(sum_of "$f")" "$f"; done > MANIFEST)
  # the archive may hold credentials of the manifest: readable by this user only
  # without COPYFILE_DISABLE and --no-xattrs the tar of macOS adds an AppleDouble `._name` for every file with extended
  # attributes, which a Linux tar extracts as a real file next to it (and unpack would place it in the node's home)
  # an `a && b` list that fails does not stop `set -e`: a failed tar is checked by hand, and leaves no half archive
  if ! COPYFILE_DISABLE=1 tar --no-xattrs -czf "$OUT" -C "$T" jarvis-channels; then
    rm -f "$OUT"; echo "archivio non scritto (tar fallito)${STOP:+: questa macchina resta ferma, di nuovo pack --stop}" >&2; exit 1
  fi
  chmod 600 "$OUT"
  echo "archivio: $OUT ($(du -h "$OUT" | cut -f1))${MANI:+, con il manifest dei job principali: contiene credenziali, cancellalo dopo unpack}"
  ;;
unpack|spacchetta)
  # su Linux un'unità di sistema dello stesso nome si rifiuta prima di toccare qualsiasi cosa
  system_unit_check || exit 1
  # una cartella con già uno stato si accetta solo per il RITORNO: la macchina che aveva ceduto (handoff-out) riprende lo
  # stato che il nodo ha fatto crescere, con un motivo dichiarato. Senza uno dei due, mai sovrascrivere
  OVER=
  if [ -e "$HOME_C/channels.sqlite" ]; then
    if [ -n "${JC_UNPACK_OVER:-}" ] && [ -e "$HOME_C/handoff-out" ]; then OVER=1
    else
      echo "qui c'è già uno stato: non lo sovrascrivo"
      [ -z "${JC_UNPACK_OVER:-}" ] || echo "JC_UNPACK_OVER vale solo su una macchina che ha ceduto lo stato: qui manca $HOME_C/handoff-out" >&2
      exit 1
    fi
  fi
  # il binario che install metterebbe in servizio, e che sia fresco, si controlla PRIMA di estrarre: dopo, lo stato sarebbe
  # già al suo posto e il ruolo scritto, con un install che esce 1 e nessun servizio riavviato (Difetto 3 del 30/11).
  # Sul Mac del ritorno JC_NEW è una copia fresca del binario che il Mac già esegue (cp senza -p: data di adesso)
  UNPACK_BIN=${JC_NEW:-${CARGO_TARGET_DIR:-$REPO/target}/release/jarvis-channels}
  [ -x "$UNPACK_BIN" ] || { echo "manca il binario: cargo build --release"; exit 1; }
  fresh_check "$UNPACK_BIN" || exit 1
  ARC=${2:?archivio}
  # looked at before anything is extracted: a bad archive leaves no trace
  tar -tzf "$ARC" 2>/dev/null | grep -q '^jarvis-channels/MANIFEST$' || { echo "archivio senza MANIFEST: non si apre" >&2; exit 2; }
  kind=$(tar -xzOf "$ARC" jarvis-channels/archive-kind 2>/dev/null | tr -d ' \n' || true)
  [ "$kind" = cold ] || [ -n "${JC_ALLOW_HOT_ARCHIVE:-}" ] || { echo "archivio fatto a caldo (origine accesa): non si apre, due dispositivi WhatsApp insieme. Rifare con pack --stop; per una prova: JC_ALLOW_HOT_ARCHIVE=1" >&2; exit 1; }
  # i segreti che la configurazione dell'archivio chiede (su macOS nel Portachiavi, altrove, o con JC_SECRETS_DIR, in file
  # sotto secrets/): uno mancante fa partire un servizio che va in panico all'avvio, quindi si controlla qui, prima di
  # estrarre
  miss=0
  for k in $(tar -xzOf "$ARC" jarvis-channels/config.json 2>/dev/null | grep -o '"keychain:[^"]*"' | tr -d '"' | sed 's/^keychain://' | sort -u); do
    svc=${k%%/*}; acc=${k#*/}
    if [ "$OS" = Darwin ]; then ok=$(security find-generic-password -s "$svc" -a "$acc" >/dev/null 2>&1 && echo 1 || true)
    else ok=$([ -s "${JC_SECRETS_DIR:-$HOME_C/secrets}/$svc/$acc" ] && echo 1 || true); fi
    [ -n "$ok" ] || { echo "manca il segreto: $svc / $acc" >&2; miss=1; }
  done
  if [ $miss != 0 ]; then
    echo "archivio non aperto: niente cambiato." >&2
    if [ "$OS" = Darwin ]; then echo "Aggiungi i segreti mancanti con: security add-generic-password -s <servizio> -a <uso> -w '<valore>' -U" >&2
    else echo "Aggiungi i segreti mancanti come file (0600): ${JC_SECRETS_DIR:-$HOME_C/secrets}/<servizio>/<uso>" >&2; fi
    exit 1
  fi
  # an archive with the manifest: repos cloned, required tools on PATH and secrets in place, before anything is extracted
  HAS_MANI=
  if tar -tzf "$ARC" 2>/dev/null | grep -q '^jarvis-channels/principale-manifest.txt$'; then
    HAS_MANI=1
    pm=$(mktemp); tar -xzOf "$ARC" jarvis-channels/principale-manifest.txt > "$pm"
    python3 "$MANI_PY" preflight --manifest "$pm" --home "$HOME" --os "$OS" --secrets-dir "${JC_SECRETS_DIR:-$HOME_C/secrets}" \
      || { rm -f "$pm"; echo "archivio non aperto: niente cambiato" >&2; exit 1; }
    rm -f "$pm"
    # the guard goes in as ~/.local/bin/gws (below): a real gws installed there would be shadowed or overwritten
    if [ "$OS" != Darwin ] && [ -e "$GWS_GUARD_AT" ] && ! is_gws_guard "$GWS_GUARD_AT"; then
      echo "c'è un gws vero in $GWS_GUARD_AT: lì va la sua guardia. Installa gws con un altro prefisso npm (es. /usr/local). Niente cambiato" >&2; exit 1
    fi
  fi
  # the files belong to this machine's user (never the uid of the packing machine) and stay private to it
  umask 077
  # Il file di stato che il ritorno sposta in prima-<epoca>/ (media/ no: si sovrascrive file per file, come sempre). host-role-floor
  # resta dov'è: la soglia non scende mai
  OVER_FILES="channels.sqlite channels.sqlite-wal channels.sqlite-shm whatsapp.db whatsapp.db-wal whatsapp.db-shm jobs.json config.json engine.json topics.json sessions.json gh.sb wall.sb RULES.md jobs-archiviati.json voce service.env host-role handoff-out handoff-at handoff-epoch"
  # tolto ciò che l'estrazione ha messo e rimesso ciò che c'era: per un ritorno che non va a buon fine
  undo_over() {
    for f in $OVER_FILES; do
      rm -rf "$HOME_C/$f"
      [ ! -e "$PRIMA/$f" ] || mv "$PRIMA/$f" "$HOME_C/$f"
    done
    rmdir "$PRIMA" 2>/dev/null || true
    echo "stato di prima rimesso al suo posto ($PRIMA); il servizio resta fermo: nessuno ha toccato niente, ma nemmeno lo riaccende (mac-role lo riaccende)" >&2
  }
  # tutto ciò che questo unpack ha messo al suo posto, tolto: ognuno dei fallimenti sotto passa di qui
  unpack_fail() { # messaggio
    echo "$1" >&2
    rm -rf "$HOME_C/channels.sqlite" "$HOME_C/whatsapp.db" "$HOME_C/home" "$HOME_C/repos" "$HOME_C/keys" "$HOME_C/MANIFEST" "$HOME_C/archive-kind" "$HOME_C/principale-manifest.txt"
    [ -z "$OVER" ] || undo_over
    exit 1
  }
  if [ -n "$OVER" ]; then
    # epoca del ruolo nuovo: sopra il ruolo di qui, la soglia e quella del passaggio dell'archivio (si legge prima di spostare
    # host-role; un file illeggibile ferma tutto prima di cambiare qualcosa)
    FLOOR=$(floor_of) || { echo "ritorno fermato: lo stato è com'era" >&2; exit 1; }
    AE=$(tar -xzOf "$ARC" jarvis-channels/handoff-epoch 2>/dev/null | tr -d ' \n' || true)
    case "$AE" in ''|*[!0-9]*) AE=0 ;; esac
    OVER_EPOCH=$(( $(max "$(max "$FLOOR" "$(( ${JC_EPOCH:-$(role_epoch || true)}0 / 10 ))")" "$AE") + 1 ))
    # il servizio di qui (su un Mac `mac` gira, solo lo scheduler) si ferma, e la fermata si prova come nel passaggio: né pid
    # né chi tiene la cartella (instance.lock). Solo dopo si sposta qualcosa: lo scheduler riscriverebbe jobs.json e
    # channels.sqlite sotto i piedi (Difetto 2 del 30/11)
    svc_stop
    [ -z "$(svc_pid)" ] || { echo "ritorno fermato: il servizio risulta ancora acceso, lo stato è com'era" >&2; exit 1; }
    ! lock_held || { echo "ritorno fermato: un'istanza tiene ancora la cartella ($HOME_C/instance.lock), lo stato è com'era" >&2; exit 1; }
    PRIMA="$HOME_C/prima-$(date +%s)"
    mkdir -p "$PRIMA"
    for f in $OVER_FILES; do
      [ ! -e "$HOME_C/$f" ] || mv "$HOME_C/$f" "$PRIMA/$f"
    done
    echo "ritorno ($JC_UNPACK_OVER): lo stato di prima è in $PRIMA" >&2
  fi
  # the lease id of THIS machine, kept across the service.env the archive brings (it never carries one: NO_TRAVEL)
  # (a way back has just moved it into $PRIMA); written back after the fingerprints are checked
  OWN_LEASE_ID=$(cat "$HOME_C/service.env" ${PRIMA:+"$PRIMA/service.env"} 2>/dev/null | grep '^TOPICS_PRIMARY_LEASE_MACHINE_ID=' | tail -n 1 | cut -d= -f2- || true)
  mkdir -p "$HOME_C" && tar -xzf "$ARC" -C "$HOME_C" --strip-components 1 --no-same-owner
  # ogni file dell'archivio uguale a com'è partito, o niente parte
  bad=0
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    want=${line%%  *}; f=${line#*  }
    [ "$(sum_of "$HOME_C/$f")" = "$want" ] || { echo "impronta diversa: $f"; bad=1; }
  done < "$HOME_C/MANIFEST"
  if [ $bad = 1 ]; then unpack_fail "archivio rovinato: stato tolto, servizio non acceso"; fi
  # la sessione di WhatsApp sta in whatsapp.db accanto allo stato: un percorso di un'altra macchina (config.json di un altro
  # sistema) fa non partire il canale. Fuori dalla cartella dati si riscrive su quella di qui; scrittura atomica, 0600
  python3 - "$HOME_C" <<'PY' || unpack_fail "config.json non riscritto (whatsapp.store): stato tolto, servizio non acceso"
import json, os, sys
home_c = os.path.normpath(sys.argv[1])
p = os.path.join(home_c, "config.json")
if not os.path.isfile(p):
    sys.exit(0)
cfg = json.load(open(p))
wa = ((cfg.get("channels") or {}).get("whatsapp")) if isinstance(cfg, dict) else None
store = wa.get("store") if isinstance(wa, dict) else None
if isinstance(store, str) and store and not os.path.normpath(store).startswith(home_c + os.sep):
    wa["store"] = os.path.join(home_c, "whatsapp.db")
    tmp = p + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(cfg, f, indent=2, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp, p)
    print("whatsapp.store riscritto: %s -> %s" % (store, wa["store"]), file=sys.stderr)
PY
  # l'indirizzo di Topics visto da questa macchina (engine.json, chiave "topics"): sull'altra è un altro; si scrive prima che
  # il servizio parta, e un'estrazione successiva non lo cancella. Vuota = com'è nell'archivio
  if [ -n "${JC_TOPICS_URL:-}" ]; then
    python3 - "$HOME_C/engine.json" "$JC_TOPICS_URL" <<'PY' || unpack_fail "engine.json non riscritto (JC_TOPICS_URL): stato tolto, servizio non acceso"
import json, os, sys
p, url = sys.argv[1:3]
cfg = json.load(open(p)) if os.path.isfile(p) else {}
cfg["topics"] = url
tmp = p + ".tmp"
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f:
    json.dump(cfg, f, indent=2, ensure_ascii=False)
    f.write("\n")
os.replace(tmp, p)
PY
  fi
  # the files of the manifest at their paths (a conflict places nothing and starts nothing); the bundles were used by
  # principale-setup.sh before, from the archive itself
  if [ -n "$HAS_MANI" ]; then
    # every gws folder must open with the key that came (checked before anything is placed), and its files get a copy
    # gws cannot touch (credential-backup): a credentials.enc lost on the node is restored from there, not by a login.
    # Nel ritorno un file di casa diverso non ferma: quello di prima va in prima-<epoca>/home/ (--over); la chiave gws
    # diversa sì
    if ! python3 "$MANI_PY" place --from "$HOME_C" --home "$HOME" --secrets-dir "$SEC_DIR" --key-check "$REPO/tools/gws-guard" --backup-dir "$HOME_C/credential-backup" ${OVER:+--over "$PRIMA"}; then
      unpack_fail "file del manifest non messi: stato tolto, servizio non acceso"
    fi
    # the secrets the scheduler hands to command jobs as variables (names only: values stay in the secret store)
    python3 "$MANI_PY" job-secrets --manifest "$HOME_C/principale-manifest.txt" --out "$HOME_C/job-secrets" >&2
    # gws reads its key from .encryption_key (a link into the secret store), never from a keyring; every call of the
    # jobs goes through the guard first (~/.local/bin is ahead of the npm install on the service PATH, on the PATH a job
    # sets and on a login shell's): with a key that does not open credentials.enc gws is never run
    if [ "$OS" != Darwin ]; then
      set_service_env GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND file
      mkdir -p "$(dirname "$GWS_GUARD_AT")" && ln -sfn "$REPO/tools/gws-guard" "$GWS_GUARD_AT"
    fi
    rm -rf "$HOME_C/home" "$HOME_C/repos" "$HOME_C/keys" "$HOME_C/principale-manifest.txt"
  fi
  rm -f "$HOME_C/MANIFEST" "$HOME_C/channels.plist" "$HOME_C/archive-kind"
  [ ! -f "$HOME_C/service.env" ] || { sed "s|@HOME@|$HOME|g" "$HOME_C/service.env" > "$HOME_C/service.env.tmp" && mv "$HOME_C/service.env.tmp" "$HOME_C/service.env"; chmod 600 "$HOME_C/service.env"; }
  # il ritorno: un archivio senza service.env non toglie quello di qui (spostato in prima-<epoca>/ con il resto)
  [ -z "$OVER" ] || [ -f "$HOME_C/service.env" ] || [ ! -f "$PRIMA/service.env" ] || cp -p "$PRIMA/service.env" "$HOME_C/service.env"
  [ -z "$OWN_LEASE_ID" ] || set_service_env TOPICS_PRIMARY_LEASE_MACHINE_ID "$OWN_LEASE_ID"
  # il ritorno: l'inoltro dei messaggi al nodo era di quando questa macchina era `mac`; ora i canali sono qui. Sul Mac anche
  # l'interruttore di gws «la chiave da file» (lo mette il nodo): qui gws resta sul suo Portachiavi
  if [ -n "$OVER" ] && [ -f "$HOME_C/service.env" ]; then
    DROP='^JARVIS_RELAY_CMD='; [ "$OS" != Darwin ] || DROP='^\(JARVIS_RELAY_CMD\|GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND\)='
    { grep -v "$DROP" "$HOME_C/service.env" || true; } > "$HOME_C/service.env.tmp" && mv "$HOME_C/service.env.tmp" "$HOME_C/service.env"; chmod 600 "$HOME_C/service.env"
  fi
  touch "$HOME_C/cutover-done"
  rm -f "$HOME_C/handoff-out"
  # the main role from the handoff instant: before it the Mac ran these jobs, from it this machine does
  if [ -n "$OVER" ]; then
    # `tutti`, non `principale`: un Mac principale salterebbe i suoi job `mac` (ottanta). Epoca sopra tutto ciò che c'era
    write_role tutti "" "" "$OVER_EPOCH"
  elif [ -f "$HOME_C/handoff-at" ]; then write_role principale "$(cat "$HOME_C/handoff-at")" "" "$(cat "$HOME_C/handoff-epoch" 2>/dev/null || echo 1)"
  else
    # without any handoff trace a folder with no host-role runs everything (legacy single machine): the floor is the
    # trace that keeps this one closed until a role is written
    write_floor "$(floor_of || echo 1)"
    echo "archivio senza handoff-at (fatto a caldo): ruolo non scritto, la macchina resta chiusa finché non si scrive (cutover.sh role)" >&2
  fi
  # JC_NO_SERVICE: stato al suo posto e basta; l'indirizzo di Topics, la sua rete, il hub si sistemano prima, poi `install`
  if [ -n "${JC_NO_SERVICE:-}" ]; then
    echo "servizio NON avviato (JC_NO_SERVICE=$JC_NO_SERVICE): stato al suo posto. Poi: JC_DA_CARTELLA=unpack $0 install (o JC_NEW=<binario> $0 install)" >&2
  else
    # è la prima accensione di questa macchina: il binario è quello compilato qui da questo albero, dichiarato.
    # Nel ritorno il servizio riparte con kickstart -k (install), senza il relay di quando era `mac`
    JC_DROP_RELAY=${OVER:+1} JC_DA_CARTELLA=${JC_DA_CARTELLA:-unpack} /bin/sh "$0" install
  fi
  ;;
esac
