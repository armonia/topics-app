# Tasks: disk-frugality

- [x] T1 default `gcForeign=merged` (`shared/worktree-settings.ts`). Barra: `app-settings.test.ts`, `nodes.worktrees.test.ts`.
- [x] T2 piano GC con le rimozioni esterne (`worktree-gc-passes.ts`). Barra: `worktree-gc-root.test.ts` «the plan shows the merged foreign worktree».
- [x] T3 review già su main: free-checkout silenzioso (`worktree-gc.ts`). Barra: `worktree-gc.test.ts`.
- [x] T4 scadenza copie pre-riavvio in `data/backups` (`backup-retention.ts`, `backup-prune.ts`, `disk-budget-check.ts`). Barra: `backup-retention.test.ts`.
- [x] T5 `--dry-run` di `disk-budget-check.ts` e comando d'installazione dei job (non eseguito). Barra: dry-run sul DB vivo, nessun file toccato.
