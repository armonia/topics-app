# Quarantena della CI: un rosso che la PR non ha causato non la ferma

## Perché
Il 09-10/12 main è diventato rosso 5 volte per cause esterne alle PR (test che leggeva la HOME del runner, ai-bridge orfano, route-latency 5,75 vs 5,55 ms su un nodo light, avviso nuovo su `css-what`, test indietro sulla spec). Ogni volta `mainRedStop` ha fermato tutti i land e ogni PR ha ereditato il rosso: 1-2 ore di blocco per volta.

Stato dell'arte: Google TAP rilancia un test rosso sullo stesso commit e lo segna instabile se passa (~16% dei test ha flakiness, 1,5% dei run); Trunk Flaky Tests e BuildPulse mettono in quarantena: il test gira e si riporta, ma non decide il verdetto, con un ticket per test; GitHub merge queue serializza ma non distingue un rosso esterno, quindi non basta da sola. Si prende il pezzo minimo: rerun sullo stesso albero + raggiungibilità dal diff + stato versionato + card.

## Cosa cambia
- **Rilevamento** (`scripts/test-unit-shards.ts`): ogni file rosso gira una seconda volta; verde = instabile; rosso su un file che il diff (`HEAD^1`, `selectForBase`) non raggiunge = esterno. Un file che il diff modifica non va mai in quarantena.
- **Stato versionato**: `quarantine.json` sul ramo `ci-state` (nessun commit su main per un flake). Il job `quarantine-update` (unico con `contents: write`) applica gli eventi di shard e gates. Regole pure in `shared/ci-quarantine.ts`.
- **Uscita**: 10 run verdi di fila su main; un rosso azzera.
- **Tetto**: più di 10 file o uno oltre 14 giorni → card d'allarme (mai un rosso: riporterebbe il blocco).
- **Card sul board**: `main-ci-watch` legge `ci-state` e apre una card per voce con log, run e scadenza (14 giorni), una per giorno d'allarme.
- **Cancelli non-test**: avvisi sulle dipendenze rossi solo se il diff tocca `package.json`/lockfile/baseline, altrimenti quarantena + card (`ci-quarantine.ts gate`); i tetti di route-latency vincolano solo sul runner di riferimento (GitHub-hosted), sui self-hosted sono un avviso.

## Barra
`bun test scripts/ci-quarantine.test.ts` (14 test): un test che fallisce 1 volta su 2 passa nel runner vero, entra in quarantena, esce dopo 10 verdi; **mutazione**: senza `TOPICS_QUARANTINE_FILE` lo stesso run esce rosso. Più card, tetto, cancello dipendenze (diff altrove → verde, diff sul lockfile → rosso). Ciò che è verde resta verde (`main-ci-watch.test.ts`).

## Rollout
Nessuna modifica al nodo Hetzner. Al primo rosso instabile il job crea il ramo `ci-state` da solo.

## Fuori
- e2e Playwright: già `retries: 2` sulle PR; la quarantena per spec viene dopo, se serve.
- Merge queue e CI a due velocità (altre lane).
