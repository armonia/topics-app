bad=0
run() { n=$1; shift; "$@" > /tmp/$n.log 2>&1; c=$?; echo "RESULT $n exit=$c"; [ $c = 0 ] || { bad=1; tail -40 /tmp/$n.log | cut -c1-260; }; }
run types bun run typecheck
for x in client tests:client e2e; do run "types-${x//:/-}" bun run typecheck:$x; done
run gates bun run gates:fast
for x in spec-coverage ui-language identifier-language words deadcode deadcode-prod deadcode-blindspots names client-ceiling; do grep -q "\"check:$x\"" package.json && run $x bun run check:$x; done
run append bun run scripts/check-spec-append.ts --base origin/main
run req-ids bun run scripts/check-req-ids.ts
run workref node_modules/.bin/spec-flow check-work-ref --base origin/main
run design-system node_modules/.bin/spec-flow check-design-system
run ds-lint bun run lint:design-system
MIGRATION_BASE_REF=origin/main run migrations bun run check:migrations
run lint bun run lint
run build bun run build:client
run bundle bun run check:bundle
grep -aiE "total|entry|raw|gz" /tmp/bundle.log | head -12 | sed 's/^/WEIGHT /'
exit $bad
