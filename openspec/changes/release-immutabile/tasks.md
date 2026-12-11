# Tasks: release-immutabile

## T1 Release immutabile (`scripts/release.sh`, `scripts/release-run-dir.sh`)
- [x] build da worktree staccata del solo commit, install frozen, cancello prima del client, bundle per albero, smoke isolato, sola lettura, `.release-ok` per ultimo
- [x] switch/rollback con rename atomico di `current`/`previous`, lucchetto, prune (ultime 5), adopt/leave
- Barra: `bun test tests/unit/release-script.test.ts` esce 0

## T2 Lo stato resta fuori (`server/lib/data-dir.ts`, `start-prod.sh`, `server-watch.sh`)
- [x] `TOPICS_STATE_ROOT`: radice di stato senza dichiarare un'istanza (socket e segreti invariati), ignorata da un processo di test
- [x] `start-prod.sh` lancia `current` se pronta; il watcher salta gli eventi in modalità release
- [x] land sul checkout in modalità release → `release.sh deploy main` (`server/lib/release-deploy.ts`)
- Barra: `bun test tests/unit/release-mode.test.ts tests/unit/state-dir-single-door.test.ts` esce 0

## T3 Script fuori dal repo (script di rilascio del Mac, commit separato nel loro repo)
- [x] `topics-riavvio-a-zero-turni`: in modalità release build prima della finestra, `release.sh switch` nella finestra, niente controlli sul checkout; URL e token configurabili
- [x] `topics-pr-in-produzione`: build della testa della PR durante la CI, niente pubblicazione del client a parte
- [x] `topics-pubblica-client`: rifiuta in modalità release (exit 9)
- [x] `devreap`, `mac-health`, `dopo-aggiornamento-macos`: riconoscono il server sotto `~/.topics/releases/`

## T4 Prova su seconda istanza (porta 3493, DB di produzione copiato, dispatch spento nella copia, HOME isolata)
Carico del Mac 20-26 durante tutte le misure.

| Misura | Prima (log di produzione) | Dopo (seconda istanza) |
|---|---|---|
| merge → server nuovo, checkout pulito | ~80 s (riavvio + client) | 98 s via `topics-riavvio-a-zero-turni`: build 38 s (bundle dalla cache per albero, costruito durante la CI) + switch e boot |
| merge → server nuovo, checkout sporco o su un altro ramo | rifiutato, 21-55 min fino a pulizia a mano (24 rifiuti nel log) | 76 s, checkout su `other-branch` con file modificati e non tracciati |
| rollback | `git reset` + riavvio, a mano | 22 s e 30 s (link + boot) |
| build rotta (`export const broken = ;`) | arrivava al checkout vivo, la fermava il cancello del watcher | exit 3 in 19 s, `current` fermo, cartella tolta |

## Passaggio della produzione (lo fa lobster-api, non questa lane)
Prerequisito: PR unita e checkout di produzione su un main che la contiene (rilascio normale).

Switch, un comando (costruisce origin/main, sposta `current`, riavvia una volta il supervisore con SIGTERM, aspetta healthz sul commit):

    bash ~/Projects/Topics/topics-app/scripts/release.sh adopt origin/main

Rollback a una release precedente (secondi):

    bash ~/.topics/releases/current/scripts/release.sh rollback

Ritorno al vecchio meccanismo (server dal checkout):

    bash ~/.topics/releases/current/scripts/release.sh leave
