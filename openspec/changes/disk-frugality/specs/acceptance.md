# Acceptance: disk-frugality

## Barra eseguibile
```sh
bun test server/services/worktree-gc.test.ts server/services/worktree-gc-root.test.ts \
  server/lib/backup-retention.test.ts server/services/app-settings.test.ts \
  server/routes/app-settings.test.ts server/routes/nodes.worktrees.test.ts   # exit 0
topics-gates-ci .                                                    # exit 0
DATA_DIR=<live>/data bun run scripts/disk-budget-check.ts --dry-run           # elenca, non tocca
```

## Scenari
- Piano GC con `gcForeign=merged`: la voce esterna già su main ha `planned.action = "reap"`, niente rimosso (`worktree-gc-root.test.ts`).
- Card review + pulita + su main: `free-checkout` e commento sulla card (ramo già in origin/main, `git switch <ramo>` per ripartire); con un file ignorato suo resta, motivo «file ignorato suo: <percorso>». Review sporca, non su main, ramo sparito o `reuse`: `keep` (`worktree-gc.test.ts`).
- Worktree esterno già su main: con un file ignorato non rigenerabile (`.env.local`) resta e il piano lo dice; con solo `node_modules` si toglie (`worktree-gc-root.test.ts`, `own-ignored-file.test.ts`).
- `TOPICS_BACKUP_KEEP` 1 o 2 vale 3 (`backup-retention.test.ts`).
- Copie pre-riavvio: le ultime 3 e quelle sotto 7 giorni restano; snapshot giornalieri e copie nominate mai candidate; `--dry-run` non crea il cestino (`backup-retention.test.ts`).

## Mutazione sul punto critico
Togliere `!input.hasRealDirt` da `isReviewAlreadyOnMain` deve far fallire «review → keep se … sporca».
