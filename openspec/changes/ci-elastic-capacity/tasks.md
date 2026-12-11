# Tracce

Lo stato di ogni traccia lo dà git o la sua barra, non la casella.

- [ ] **T0, misura.** `scripts/ci-queue-report.ts` + test. Barra: `bun test scripts/ci-queue-report.test.ts` esce 0; `bun run scripts/ci-queue-report.ts --hours 24 --bar` esce 1 oggi (attesa p50 9-12 min).
- [ ] **T1, main giudica la punta.** #2954 (lobster-api). Barra: la sua; dopo il merge, run complete di main in un'ora di merge ≤ 2.
- [ ] **T2, quarantena.** #2952 (lobster-api). Barra: la sua; run PR rosse per un test non toccato dal diff = 0 nella misura a 24 h.
- [ ] **T3, il PC prende le PR quando è libero.** `ci.yml` (job `hcloud` anche sulle PR dello stesso repo con PC_CI=1, `book_node: false`), `hcloud-runner.yml` (input `book_node`), broker `ci-pc-broker` (`pc_ci_value`, in setup). Barra: `bun test scripts/light-placement-fork-safety.test.ts scripts/ci-changes.test.ts` esce 0 (una PR da fork non arriva mai al PC); `ci-pc-broker --selftest` esce 0; dal vivo, nella misura a 24 h, job sui runner `pc-*` > 0 e attesa p50 di prepare-e2e ed e2e sulle PR sotto i 14 min di oggi.
- [ ] **T4, meno passaggi** (dopo T3 verde per 48 h). Via prenotazioni `pn-*` del nodo, `light-placement`, corsia dei rilasci (`e2e placement` resta: fa la mappa del PC). Barra: diff netto negativo; i check obbligatori restano gli stessi; `ci-queue-report` resta verde.
- [x] **T5, macOS mai rosso per fame.** Un job macOS senza runner si rilancia invece di contare come rosso; i job macOS solo su main e sulle PR che toccano i loro file. Barra: nella misura a 24 h, PR rosse solo per un job macOS mai partito = 0. Fatto: `ci-rerun-starved.yml` rilancia i job che GitHub ha annullato senza mai dargli un runner (letto dalla sua annotazione), al massimo due volte e solo sull'ultima run del ramo; `process-groups` già gira solo se `changes` lo chiede.
