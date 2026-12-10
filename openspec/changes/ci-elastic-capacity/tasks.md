# Tracce

Lo stato di ogni traccia lo dà git o la sua barra, non la casella.

- [ ] **T0, misura.** `scripts/ci-queue-report.ts` + test. Barra: `bun test scripts/ci-queue-report.test.ts` esce 0; `bun run scripts/ci-queue-report.ts --hours 24 --bar` esce 1 oggi (attesa p50 9-12 min).
- [ ] **T1, main giudica la punta.** #2954 (lobster-api). Barra: la sua; dopo il merge, run complete di main in un'ora di merge ≤ 2.
- [ ] **T2, quarantena.** #2952 (lobster-api). Barra: la sua; run PR rosse per un test non toccato dal diff = 0 nella misura a 24 h.
- [ ] **T3, capacità che segue la coda** (solo dopo l'ok sulla scelta 1). `deploy/ci-autoscaler/`: controllore sul nodo permanente, runner JIT su cx43 da snapshot, riuso entro l'ora, 10 min di inattività, tetto € dall'API Hetzner. Barra: test del controllore senza rete (coda finta → crea/riusa/spegne/si ferma al tetto, mutazione: togli il controllo del tetto e il test diventa rosso); dal vivo, `ci-queue-report --hours 24 --bar` esce 0 e la spesa del progetto resta sotto il tetto.
- [ ] **T4, meno passaggi** (dopo T3 verde per 48 h). Via prenotazioni `pn-*`, `light-placement`, `e2e placement`, corsia dei rilasci. Barra: diff netto negativo; i check obbligatori restano gli stessi; `ci-queue-report` resta verde.
- [ ] **T5, macOS mai rosso per fame.** Un job macOS senza runner si rilancia invece di contare come rosso; i job macOS solo su main e sulle PR che toccano i loro file. Barra: nella misura a 24 h, PR rosse solo per un job macOS mai partito = 0.
