#!/bin/bash
# Films "Riporta" (WINDOW-10) in the real app, before and after, side by side.
#
#   film-reattach.sh <before.app> <after.app> [out-dir]
#
# NEVER BESIDE A TOPICS THAT IS RUNNING. The shell looks for a server on 3333 and
# keeps its own door on 13333: a copy started beside the real app joins the real
# server, home or not, and the clicks below land in the person's own tabs (it
# happened on 29/12/2026). So it refuses on a Mac that has Topics, running or not,
# and while either door answers. The place for it is a Mac of the CI.
#
# Each app is copied, and the copy gets its own home, its own server and invented
# chats. A script added to the copy of its pages does the clicking, so the pointer
# stays where it is. The windows do come to the front: it starts only when
# `mac-libero` says that nobody is using the Mac, and closes everything as soon as
# somebody is back. With "-" as the second app it films the first one alone.
set -euo pipefail

[ $# -ge 2 ] || { sed -n '2,17p' "$0"; exit 2; }
for installed in "/Applications/Topics.app" "$HOME/Applications/Topics.app" "$HOME/.topics/daemon-state.json"; do
  if [ -e "$installed" ]; then
    echo "Topics lives on this Mac ($installed): nothing was opened"
    exit 75
  fi
done
server=3333
for door in "$server" "1$server"; do
  if nc -z 127.0.0.1 "$door" 2> /dev/null; then
    echo "a Topics is running here (port $door): nothing was opened"
    exit 75
  fi
done
if [ -z "${CI:-}" ]; then
  "$HOME/bin/mac-libero" || { echo "the Mac is in use: nothing was opened"; exit 75; }
fi

repo="$(cd "$(dirname "$0")/../.." && pwd)"
out="${3:-$PWD/reattach-film}"
work="$(mktemp -d /tmp/film-reattach.XXXXXX)"
mkdir -p "$out"
pids=()
stop() {
  for pid in "${pids[@]:-}"; do [ -n "$pid" ] && kill "$pid" 2>/dev/null || true; done
  pids=()
}
# The copies are left in /tmp, which macOS empties by itself.
trap 'stop; [ -n "${guard:-}" ] && kill "$guard" 2>/dev/null; echo "copies in $work"' EXIT
trap 'echo "somebody is back: stopped"; exit 75' TERM
if [ -z "${CI:-}" ]; then
  ( while "$HOME/bin/mac-libero" 20 > /dev/null; do sleep 1; done; kill -TERM $$ ) &
  guard=$!
fi

film() { # name, app, port
  local name="$1" app="$2" port="$3"
  local copy="$work/$name.app" pages="$work/$name-pages" data="$work/$name-data" home="$work/$name-home"
  mkdir -p "$data" "$home"
  cp -R "$app" "$copy"
  # Same length: the name is inside the program too.
  LC_ALL=C perl -pi -e 's/io\.armonia\.topics\.tauri/io.armonia.topics.video/g' "$copy/Contents/MacOS/app" "$copy/Contents/Info.plist"
  codesign --force --deep -s - "$copy" 2>/dev/null
  cp -R "$copy/Contents/Resources/_up_/_up_/public" "$pages"

  DATA_DIR="$data" BUN_PORT="$port" "$repo/scripts/start-test-server.sh" > "$out/$name-server.log" 2>&1 &
  pids+=($!)
  for _ in $(seq 60); do curl -sf -o /dev/null "http://127.0.0.1:$port/api/topics" && break; sleep 1; done
  local flying other
  other="$(curl -sf -H 'Content-Type: application/json' -d '{"name":"Icone del menu"}' "http://127.0.0.1:$port/api/topics" | plutil -extract id raw -o - -)"
  flying="$(curl -sf -H 'Content-Type: application/json' -d '{"name":"Menu: larghezze uguali"}' "http://127.0.0.1:$port/api/topics" | plutil -extract id raw -o - -)"
  cat > "$pages/film-driver.js" <<JS
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const open = (id) => window.dispatchEvent(new CustomEvent('topics:open-topic', { detail: { topicId: id, mode: 'permanent' } }));
(async () => {
  await wait(5000);
  if (new URLSearchParams(location.search).has('space')) {
    document.querySelector('[data-testid="window-reattach"]')?.click();
    return;
  }
  open('$flying'); await wait(700);
  open('$other'); await wait(700);
  window.dispatchEvent(new CustomEvent('topics:tear-off', { detail: { paneIds: ['$flying'], at: { x: 620, y: 260 } }, cancelable: true }));
})();
JS
  perl -0pi -e 's#</body>#<script src="/film-driver.js" defer></script></body>#' "$pages/index.html"

  HOME="$home" CFFIXED_USER_HOME="$home" TOPICS_HOME="$data/.topics-home" TOPICS_PUBLIC_DIR="$pages" \
    "$copy/Contents/MacOS/app" > "$out/$name-app.log" 2>&1 &
  pids+=($!)
  screencapture -x -v -V 18 -D 1 "$out/$name.mov" &
  pids+=($!)
  # `wait`, so that the guard is heard while it films.
  wait $!
  stop
  sleep 2
  [ -s "$out/$name.mov" ] || { echo "$name: no film (does this terminal have the screen recording permission?)"; exit 1; }
}

film before "$1" 39531
[ "$2" = "-" ] || film after "$2" 39532
if [ "$2" != "-" ] && command -v ffmpeg > /dev/null; then
  ffmpeg -y -loglevel error -i "$out/before.mov" -i "$out/after.mov" \
    -filter_complex "[0:v]scale=-2:900[a];[1:v]scale=-2:900[b];[a][b]hstack" -an "$out/before-after.mp4"
fi
echo "films in $out"
