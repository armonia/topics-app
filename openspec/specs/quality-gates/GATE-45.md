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

La quota delle cache e' una, 10 GB, e GitHub toglie la voce letta meno di recente: il 30/12/2026 in tre ore se ne
sono scritti 27 GB e le due voci di main erano sparite 50 minuti dopo che un gruppo le aveva lette. Fuori da main
NON SHALL essere salvate le voci grandi che legge solo il loro ambito: `ci.yml` SHALL non mettere in cache
`node_modules` (l'installazione dura circa 6 secondi senza e 4 con), `channels.yml` SHALL solo leggere sulle pull
request, la cache Rust di `sidecar-smoke.yml` SHALL salvare solo sui push, e `tauri-macos-check.yml` SHALL solo leggere
la voce del Mac scritta su main (stessa `shared-key`, stessi `workspaces`).

#### Scenario: una voce grande salvata da una pull request o da un gruppo
- **GIVEN** un passo che rimette in cache `node_modules`, o che salva da una pull request in quei tre workflow
- **THEN** `tests/unit/rust-cache.test.ts` SHALL diventare rosso

La quota si libera per ordine di valore, prima che GitHub tolga la voce letta meno di recente:
`.github/workflows/ci-cache-prune.yml` SHALL eseguire `scripts/ci-cache-prune.ts` dopo «Rust server», «Sidecar smoke»,
«channels», «Release (Tauri)» e «Warm the shared CI caches», e una volta l'ora, col solo codice di main e il solo
permesso `actions: write`. NON SHALL partire direttamente su `push`: il push su main ha un tetto di lavori insieme
(GATE-49), e «Warm the shared CI caches» gira a ogni push su main. Lo
script SHALL togliere, in quest'ordine: le voci di PR chiuse, rami cancellati e gruppi di coda finiti; le voci fuori da
main con la chiave gia' su main e le versioni superate della stessa famiglia sullo stesso ramo; sopra 8,5 GB le voci
grandi fuori da main (non quelle di `topics/rust-port`), poi `channels` e smoke di main; sopra 10 GB le altre voci
grandi di main. Le voci `v0-rust-tauri-*` e `playwright-*` piu' recenti di main NON SHALL essere cancellate. Con
`--dry-run` SHALL stampare senza cancellare.

#### Scenario: la voce del Mac e' la meno letta e lo spazio e' oltre il tetto
- **GIVEN** la voce `v0-rust-tauri-macos-latest` piu' recente di main
- **WHEN** lo script sceglie cosa togliere
- **THEN** non SHALL sceglierla, e `tests/unit/rust-cache.test.ts` SHALL diventare rosso se la sceglie
