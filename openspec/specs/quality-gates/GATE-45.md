### Requirement: GATE-45 — I pezzi compilati dell'app desktop si scrivono su main, la coda li legge soltanto

Il job `tauri` di `ci.yml` gira nella coda di unione e mai su main, e una voce di cache salvata da un gruppo la legge
solo quel gruppo. Il 30/12/2026 ogni gruppo ricompilava tutto da zero sul Mac (22-37 minuti, ultimo a finire in 6 giri
su 10) e spendeva altri 2-4 minuti a salvare 900 MB che nessuno poteva leggere.
Il job `tauri` di `ci.yml` SHALL solo leggere la cache Rust (`save-if: "false"`); la scrittura SHALL avvenire solo in
`.github/workflows/ci-cache-warm.yml`, a ogni push su main, con la stessa `shared-key`, gli stessi `workspaces`, lo stesso
tipo di Mac e gli stessi comandi di compilazione. Quando la voce c'e' gia', quel job SHALL finire senza scaricarla.
Linux resta fuori: non e' mai l'ultimo a finire.

#### Scenario: un gruppo dopo un push su main
- **GIVEN** la voce del Mac scritta su main per gli stessi lockfile e la stessa versione di Rust
- **WHEN** gira `tauri (macos-latest)` in un gruppo della coda
- **THEN** le dipendenze SHALL arrivare dalla cache e il job SHALL non salvare niente

#### Scenario: le due chiavi non coincidono piu'
- **GIVEN** `shared-key`, `workspaces` o Mac diversi fra i due file, o un comando di compilazione in uno solo
- **THEN** `tests/unit/rust-cache.test.ts` SHALL diventare rosso
