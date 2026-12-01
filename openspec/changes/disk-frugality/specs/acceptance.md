# Acceptance: disk-frugality

## Barra eseguibile
```sh
bun test server/services/worktree-gc.test.ts server/services/worktree-gc-root.test.ts \
  server/lib/backup-retention.test.ts server/services/app-settings.test.ts \
  server/routes/app-settings.test.ts server/routes/nodes.worktrees.test.ts   # exit 0
~/.claude/jarvis/scripts/topics-gates-ci .                                     # exit 0
DATA_DIR=<live>/data bun run scripts/disk-budget-check.ts --dry-run           # elenca, non tocca
```

## Scenari
- Piano GC con `gcForeign=merged`: la voce esterna già su main ha `planned.action = "reap"`, niente rimosso (`worktree-gc-root.test.ts`).
- Card review + pulita + su main: `free-checkout`, nessuna nota. Review sporca, non su main, ramo sparito o `reuse`: `keep` (`worktree-gc.test.ts`).
- Copie pre-riavvio: le ultime 3 e quelle sotto 7 giorni restano; snapshot giornalieri e copie nominate mai candidate; `--dry-run` non crea il cestino (`backup-retention.test.ts`).

## Mutazione sul punto critico
Togliere `!input.hasRealDirt` da `isReviewAlreadyOnMain` deve far fallire «review → keep se … sporca».
