# Card da aprire: togliere il server Bun dopo il passo 1

Testi pronti da copiare, una card e una PR per passo, nell'ordine. Regia del 28/12: il passo 1 e il Rust
nell'app installata (3, 4) vanno avanti; la rimozione (7) aspetta 7 giorni di Rust acceso.

## Passo 1: chiuso

`bun run scripts/rust-port/inventory.ts --check` esce 0: ogni riga ha la riga Rust e la prova, oppure un
motivo scritto. L'elenco dice dove guardare; la parità di comportamento la dicono le prove citate.

## Passi 2 e 3: fatti su questo ramo

Ritorno al programma Rust precedente (RUSTSRV-13) e strumenti degli agenti senza Bun (RUSTSRV-14).
Restano da provare: su macOS, con la CLI `codex` vera, e il supervisore va riavviato una volta perché
legga il nuovo `start-prod.sh`.

## Passo 4: Rust nell'app installata (Mac, Windows, Linux)

`desktop-tauri/src-tauri/tauri.conf.json` (`externalBin`) contiene il server Bun. Manca il programma per
Windows (`scripts/server-program.ts`, `ARTIFACTS`). Le prove rosse su Windows sono curate, ma provate solo
sotto wine: confermarle col primo giro di «Rust server» su main. `server-worktrees/tests/card_close.rs` sotto
wine non si può giudicare (wine non lascia rinominare una cartella).
Fatta quando: avvio e aggiornamento dell'app provati sui tre sistemi, poi una versione pubblicata e
stabile per sette giorni.

## Passo 5: le prove di parità non leggono più il codice Bun

Le risposte diventano casi registrati, come in `tests/contract`.
Fatta quando: nessuna prova in `native/` importa o legge `server/`.

## Passo 6: spostare ciò che serve ancora fuori da `server/`

Migrazioni, `assets/rrweb.min.js`, `agents/base/SOUL.md`, i moduli usati dagli script e da `cli/`.
Fra questi il ripristino dal cestino di Topics: `scripts/topics-trash.ts` e `scripts/worktree-orphans.ts`
usano ancora `server/services/topics-trash`, e il ripristino non è in Rust.
Fatta quando: nessun file di `native/`, `scripts/`, `tests/`, `client/`, `relay/`, `shared/`, `cli/`
nomina un percorso in `server/` che il passo 7 toglie.

## Passo 7: togliere il server Bun

Dopo 7 giorni di Rust acceso. `boot/`, `routes/`, `server.ts`, le loro prove e le dipendenze solo loro.
Fatta quando: `git ls-tree -r origin/main -- server server.ts` è vuoto e il contratto è verde.

## I doppioni dentro il Rust

14 file ricopiano regole di `server-shared` e gli aiuti per date, numeri e testo alla JavaScript stanno
in 43 file. Lo spazio alla JavaScript (il caso U+0085 di `js_trim`) ha già una copia sola nei crate che
usano `server-core`; date, numeri e regole di `server-shared` restano.
Fatta quando: resta una copia sola di ogni regola.
