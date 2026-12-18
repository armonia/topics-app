# Main giudica la sua punta: una suite intera per raffica di merge, verdetto per ogni SHA

## Perché
Misurato il 10/12 (ultime 30 run PR e 34 push su main, `gh run list` + jobs API):
- PR: da creazione a verdetto **p50 56 min, p90 74 min**. L'esecuzione è piccola (gates 5.2, unit 3.1, e2e 2.2 min p50 per job); il resto è **coda**: ogni job aspetta 6-12 min p50 (max 41) prima di partire, e la catena placement→changes→prepare-e2e→e2e→check la paga 4-5 volte.
- main: fino a **7 push/ora**, ognuno una run completa (~20 job) sugli stessi runner delle PR.

## Cosa cambia
Una push su main il cui commit **non è più la punta** quando parte `changes` (punta calcolata come auto-bump: sotto i commit `[skip ci]`) salta tutti i job pesanti (stesso interruttore di `proven`) e mette lo stato `ci/superseded` = pending sul suo SHA. La run completa della punta, alla fine, scrive il suo verdetto su ogni commit che ha superato, anche attraverso una punta superata a sua volta (`scripts/ci-supersede.ts`, job `inherited verdict`). `ci-changes.ts` rifiuta una run superata come base dell'induzione. Nessuna run cancellata o sfrattata: il caso del 27/08 (37 commit giudicati da nessuno) non è rappresentabile, ogni SHA ha il verdetto suo o quello ereditato.

## Stato dell'arte (perché non altro)
- **GitHub merge queue**: raggruppa e testa il merge prima di main, ma ogni PR paga una seconda suite (≥ 10-15 min di coda+e2e qui) prima di entrare, il flusso `board_land` (squash via API) va riscritto su `merge_group`, e su piano Free i job della coda competono per gli stessi 20 slot hosted. Rimandata: risolve «main rosso», non la coda.
- **Nx/Turborepo affected**: già presente come `scripts/ci-impact.ts` (grafo di import per unit ed e2e sulle PR) e `ci-changes.ts`; la latenza misurata non è nell'esecuzione.
- **Bors/Zuul/Kodiak batching**: stesso principio (testa la punta, il verdetto vale per il lotto); qui senza bot né coda in più.

## BARRA
- `bun test scripts/ci-supersede.test.ts scripts/ci-changes.test.ts` esce 0.
- Run complete di main in un'ora di merge intensi: **prima 7** (10/12 04:00 e 10:00), **dopo ≤ 1-2** (replay delle 34 push del 10/12 con l'istante d'avvio di `changes`: 34 → 5, 562 job evitati). Misura dal vivo: `scripts/ci-impact-measure.ts`-style sulle run di main 48 h dopo il merge.
- PR che tocca un file client: p50/p90 da push a verdetto, prima 56/74 min; dopo misurato 48 h dopo il merge (obiettivo p50 ≤ 3 min non raggiungibile da questa leva sola: la coda dipende anche dai runner, vedi FUORI).
- Mutazione: una PR che rompe un test raggiunto dal diff resta rossa (questa change non tocca il percorso PR; `ci-impact` già coperto da `ci-impact.test.ts`).

## FUORI
- Runner (posti sul nodo Hetzner, CI_MAX_JOBS) e cache: leve di un'altra lane.
- Merge queue di GitHub: vedi sopra.
