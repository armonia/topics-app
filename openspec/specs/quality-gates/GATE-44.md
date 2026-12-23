### Requirement: GATE-44 — Un aggiornamento di Playwright in bun.lock fa girare tutto il tier e2e gia' sulla PR

Una PR che cambia in `bun.lock` la versione di `@playwright/test`, `playwright` o `playwright-core` SHALL far girare il
tier e2e completo (`prepare-e2e` e le shard di `e2e`, senza la riduzione di `ci-impact`) anche su `pull_request`, in
eccezione a GATE-37: un aggiornamento cambia il terreno di ogni spec, e otto consegne di Playwright con l'e2e della PR
saltato avevano fatto emergere i rossi solo nel gruppo di merge, due volte bloccando altre PR. `ci-changes.ts` SHALL
leggere `bun.lock` alla base e alla testa della PR ed emettere `e2e_full`; un lockfile illeggibile SHALL contare come
aggiornamento. Una PR che non tocca i pin di Playwright SHALL restare senza job e2e.

#### Scenario: aggiornamento di Playwright
- **WHEN** una PR porta `@playwright/test` da 1.59.1 a 1.60.0 in `bun.lock`
- **THEN** `ci-changes` emette `e2e_full=true` e `prepare-e2e` ed `e2e` girano sulla PR

#### Scenario: altro pacchetto
- **WHEN** una PR cambia in `bun.lock` solo un pacchetto che non e' di Playwright
- **THEN** `e2e_full=false` e nessun job e2e parte
