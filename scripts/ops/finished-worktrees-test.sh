#!/bin/bash
# Bar for finished-worktrees on branches merged with squash or rebase (PR merged on GitHub, but for git the
# branches are not in main). A full run with a fake HOME and a fake `gh` in PATH: no network, no real repos.
# Usage: finished-worktrees-test.sh [script]   (default: finished-worktrees next to this file; lets a mutant be tried)
S=${1:-$(cd "$(dirname "$0")" && pwd -P)/finished-worktrees}
T=$(mktemp -d /tmp/wtc-test.XXXXXX); trap 'rm -r "$T"' EXIT
T=$(cd "$T" && pwd -P); fail=0
ok() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1 (atteso $3, avuto $2)"; fail=1; fi; }
g() { git -c user.email=t@t -c user.name=t "$@"; }
export GIT_ALLOW_PROTOCOL=file GIT_TERMINAL_PROMPT=0   # il fetch verso github.com finto fallisce subito

# repo «sano»: tre rami con PR diverse; repo «rotto»: gh va in errore
mk() { # mk <nome> <url>
  git init -q -b main "$T/Projects/$1"; cd "$T/Projects/$1" || exit 2
  echo 1 > a; g add a; g commit -qm base; git remote add origin "$2"
}
wt() { # wt <repo> <ramo>: worktree con un commit che non è in main (come prima di uno squash)
  g -C "$T/Projects/$1" worktree add -q -b "$2" "$T/wt-$2" main
  echo "$2" > "$T/wt-$2/f"; g -C "$T/wt-$2" add f; g -C "$T/wt-$2" commit -qm "$2"
}
mk sano https://github.com/prova/sano.git
wt sano unito; wt sano dopo; wt sano senzapr
mk rotto https://github.com/prova/rotto.git
wt rotto ghko
oid() { git -C "$T/wt-$1" rev-parse HEAD; }
# PR unite viste da GitHub: «dopo» è stato unito al commit di allora, poi c'è un commit locale nuovo
printf 'unito\t%s\ndopo\t%s\nghko\t%s\n' "$(oid unito)" "$(oid dopo)" "$(oid ghko)" > "$T/prs"
echo 2 > "$T/wt-dopo/f"; g -C "$T/wt-dopo" commit -qam "dopo l'unione"
# tutti fermi da più di 2 giorni
find "$T"/wt-* -exec touch -h -t 202001010000 {} +

# Rami fuori da main e senza PR, fermi da N giorni (ultimo commit e file): oltre 14 il worktree va, il ramo resta.
vecchio() { # vecchio <ramo> <giorni> [sporco]
  local d; d=$(date -v-"$2"d +%s)
  g -C "$T/Projects/sano" worktree add -q -b "$1" "$T/wt-$1" main
  echo "$1" > "$T/wt-$1/f"; g -C "$T/wt-$1" add f
  GIT_COMMITTER_DATE="@$d" GIT_AUTHOR_DATE="@$d" g -C "$T/wt-$1" commit -qm "$1"
  [ -n "$3" ] && echo bozza > "$T/wt-$1/f"
  find "$T/wt-$1" -exec touch -h -t "$(date -r "$d" +%Y%m%d%H%M)" {} +
}
vecchio quindici 15; vecchio cinque 5; vecchio sporco 30 sporco
vecchio staccato 30; git -C "$T/wt-staccato" checkout -q --detach; g -C "$T/Projects/sano" branch -qD staccato
find "$T/wt-staccato" -exec touch -h -t "$(date -v-30d +%Y%m%d%H%M)" {} +

# What git status does not say: a repository cloned inside and committed, a directory git cannot open.
vecchio clone 30; git init -q -b main "$T/wt-clone/tool"; g -C "$T/wt-clone/tool" commit -q --allow-empty -m "only in the clone"
g -C "$T/wt-clone" add tool 2>/dev/null; GIT_COMMITTER_DATE="@$(date -v-30d +%s)" g -C "$T/wt-clone" commit -qm "with the clone"
vecchio closed 30; mkdir "$T/wt-closed/dir"; echo draft > "$T/wt-closed/dir/f"
find "$T/wt-clone" "$T/wt-closed" -exec touch -h -t "$(date -v-30d +%Y%m%d%H%M)" {} +
chmod 000 "$T/wt-closed/dir"; trap 'chmod 755 "$T/wt-closed/dir"; rm -r "$T"' EXIT
why() { HOME="$T" PATH="$T/bin:$PATH" "$S" --dry-run 2>&1 | sed -n "s#^tengo  $T/wt-$1 (\(.*\))\$#\1#p"; }

mkdir "$T/bin"; cat > "$T/bin/gh" <<EOF
#!/bin/bash
# gh finto: «pr list -R <repo> ... -q» stampa le righe ramo<TAB>sha; per prova/rotto esce 1
echo "\$*" >> "$T/gh.log"
case "\$*" in *prova/rotto*) echo "gh: errore" >&2; exit 1;; esac
cat "$T/prs"
EOF
chmod +x "$T/bin/gh"

ok "a clone inside: the reason" "$(why clone)" "another repository inside: tool"
case "$(why closed)" in "git cannot read the whole folder: "*dir*) r=0;; *) r=1;; esac; ok "a directory git cannot open: the reason" "$r" 0
: > "$T/gh.log"
cd / && out=$(HOME="$T" PATH="$T/bin:$PATH" "$S" 2>&1); rc=$?
[ -d "$T/wt-clone/tool/.git" ]; ok "a clone inside: kept" "$?" 0
[ -e "$T/wt-closed/f" ]; ok "a directory git cannot open: kept whole" "$?" 0
ok "giro: exit" "$rc" 0
[ -d "$T/wt-unito" ]; ok "PR unita e testa uguale: tolto" "$?" 1
[ -d "$T/wt-dopo" ]; ok "PR unita ma commit locale dopo: tenuto" "$?" 0
[ -d "$T/wt-senzapr" ]; ok "nessuna PR: tenuto" "$?" 0
[ -d "$T/wt-ghko" ]; ok "gh in errore: tenuto" "$?" 0
[ -d "$T/wt-quindici" ]; ok "fuori da main, pulito, 15 giorni: tolto" "$?" 1
git -C "$T/Projects/sano" rev-parse -q --verify refs/heads/quindici >/dev/null; ok "fuori da main, 15 giorni: ramo presente" "$?" 0
case "$out" in *"ramo  quindici resta"*) r=0;; *) r=1;; esac; ok "registro: «ramo quindici resta»" "$r" 0
[ -d "$T/wt-cinque" ]; ok "fuori da main, pulito, 5 giorni: tenuto" "$?" 0
[ -d "$T/wt-sporco" ]; ok "fuori da main, sporco, 30 giorni: tenuto" "$?" 0
[ -d "$T/wt-staccato" ]; ok "fuori da main, HEAD staccato, 30 giorni: tenuto" "$?" 0
ok "cache: una chiamata a gh per repo" "$(wc -l < "$T/gh.log" | tr -d ' ')" 2
[ $fail = 0 ] || printf '%s\n' "$out"
exit $fail
