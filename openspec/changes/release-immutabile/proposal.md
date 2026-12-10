# Rilascio da una versione immutabile, non dal checkout vivo

## Perché
La produzione gira dentro `~/Projects/Topics/topics-app`, lo stesso checkout che agenti e script toccano. Un ramo spostato da un turno nativo, una cache non ignorata (`__pycache__`), un file lasciato lì: `topics-riavvio-a-zero-turni` rifiuta il rilascio («checkout sporco», 24 rifiuti nel log, 4 nella notte del 10/12) e una volta il server è ripartito su codice non unito. Misurato nel log: un rilascio pulito va da merge a client servito in ~80 s, uno rifiutato resta fermo 21-55 minuti finché qualcuno pulisce a mano.

## Stato dell'arte
Capistrano (`releases/<ts>` + `current`, `keep_releases` 5) e i deploy atomici con symlink (rename(2) di un link temporaneo, come fanno Deployer e il flusso «atomic deploys» di Netlify/Vercel sui file statici) separano codice e stato: la cartella di una release non si scrive, i dati stanno in `shared/`, il rollback è rimettere il link. Il blue-green su due istanze vive non serve qui: il riavvio senza perdite (`lossless-restart`) dura ~20 s e i turni stanno nei broker, non nel processo.

## Cosa cambia
- `scripts/release.sh` (build | switch | deploy | rollback | prune | status): ogni release è `~/.topics/releases/<sha>`, worktree staccata del solo commit, `bun install --frozen-lockfile` (cache globale di Bun), cancello di reload, bundle del client (cache per albero: il merge riusa quello della testa della PR), smoke del server isolato, sola lettura, `.release-ok` per ultimo. `current` e `previous` si spostano con un rename atomico; lucchetto contro due rilasci insieme; si tengono le ultime 5.
- Lo stato resta dov'è: la radice di stato (`TOPICS_STATE_ROOT`, oggi il checkout) è collegata nella release per ogni voce non tracciata. `TOPICS_STATE_ROOT` non dichiara un'istanza di dati: socket di ai-bridge e PTY e segreti restano quelli di prima, quindi il passaggio riadotta i turni vivi. Un processo di test la ignora.
- `start-prod.sh` chiede a ogni avvio `scripts/release-run-dir.sh`: con un `current` pronto lancia la release, altrimenti fa come oggi. Il watcher salta gli eventi in modalità release; un land sul checkout lancia `release.sh deploy main` (`server/lib/release-deploy.ts`).
- Fuori dal repo (gli script di rilascio del Mac): `topics-riavvio-a-zero-turni` in modalità release costruisce prima della finestra e nella finestra chiama `release.sh switch` (niente più controlli sul checkout); `topics-pr-in-produzione` costruisce la testa della PR durante la CI e non pubblica il client a parte; `topics-pubblica-client` si rifiuta (il client viaggia nella release).

## Barra
- `bun test tests/unit/release-script.test.ts tests/unit/release-mode.test.ts` esce 0 (build rotta = exit 3 e `current` fermo; checkout sporco irrilevante; switch/rollback/prune; modalità accesa solo su release pronta; `TOPICS_STATE_ROOT` non cambia i socket).
- Seconda istanza (porta 3493, dati copiati, stesso lancio di `start-prod.sh`), numeri in `tasks.md`: merge→server nuovo, rollback < 30 s, deploy da un checkout sporco su un altro ramo, deploy di un commit rotto che lascia `current` dov'era.
- Ciò che è verde resta verde: `state-dir-single-door`, i test di `data-dir`, la CI della PR.

## Fuori
- Spostare i dati fuori dal checkout (`data/`, `ai-bridge/`, certificati): con `TOPICS_STATE_ROOT` è un `mv` a server fermo più una variabile, una change sua.
- Il supervisore `start-prod.sh` resta nel checkout: lo legge una volta all'avvio di launchd, il codice del server no.
- Il passaggio della produzione: lo fa lobster-api con il comando unico in `tasks.md`.
