export PATH="$HOME/.bun/bin:$PATH"
R=$PWD; OUT=$R/test-results/rc; mkdir -p "$OUT"
(bun install --frozen-lockfile && cd client && bun install --frozen-lockfile) > "$OUT/install.log" 2>&1 || { tail -20 "$OUT/install.log"; exit 1; }
W=" $* "
has(){ case "$W" in *" $1 "*) return 0;; esac; return 1; }
if has static; then
 (cd client && node node_modules/typescript7/bin/tsc -b) > $OUT/tsc-client.log 2>&1; echo "TIPI client: exit $?"; grep "error TS" $OUT/tsc-client.log | cut -c1-260 | head -20
 bun run typecheck > $OUT/tsc-all.log 2>&1; echo "typecheck: exit $?"; grep "error TS" $OUT/tsc-all.log | cut -c1-260 | sort -u | head -20
 (cd client && ./node_modules/.bin/eslint $(grep '^client/.*tsx*$' ../scripts/.rc-files | sed 's|^client/||')) > $OUT/lint.log 2>&1; echo "eslint client: exit $?"; tail -25 $OUT/lint.log
 bun test client/src/components/Board client/src/lib client/src/state shared/review-place.test.ts tests/unit/card-meta-row-completeness.test.ts server/services/tasks server/routes/board-list.size.test.ts server/attention > $OUT/unit.log 2>&1; echo "unit: exit $?"; grep -E "^\(fail\)|^ *[0-9]+ (pass|fail)|error:" $OUT/unit.log | head -40
 for c in check:comment-language check:identifier-language check:ui-language check:untraced-tests check:sleeps check:req-ids check:emdash check:dup check:bloat check:spec-coverage check:typography check:deadcode; do bun run $c > $OUT/c-$c.log 2>&1; r=$?; echo "$c: exit $r"; [ $r = 0 ] || tail -12 $OUT/c-$c.log | cut -c1-300; done
fi
if has build; then
 (cd client && ./node_modules/.bin/vite build --outDir $R/test-results/rc-bundle --emptyOutDir) > $OUT/build.log 2>&1; r=$?; echo "build: exit $r"; [ $r = 0 ] || { tail -15 $OUT/build.log; exit 1; }
fi
run(){ n=$1; shift; E2E_PORT=${RC_PORT:-13717} TOPICS_E2E_BUNDLE_DIR=$R/test-results/rc-bundle npx playwright test "$@" --project=chromium --workers=1 --retries=0 --output=$R/test-results/pw-$n --reporter=line > $OUT/t-$n.log 2>&1; echo "PROVA $n: exit $? $(date +%T)"; grep -aE "^ +[0-9]+\) |Error:|Expected|Received|passed|failed|did not run|Executable" $OUT/t-$n.log | grep -av test-server | cut -c1-300 | awk '!s[$0]++' | head -24; }
if has shots; then run shots tests/e2e/zz-review-shots.spec.ts; fi
if has e2e; then for n in $SPECS; do run $n tests/e2e/$n.spec.ts; done; fi
exit 0
