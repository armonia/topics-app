# Quarantena della CI: solo instabilità provata su main, con uscita, scadenza e tetto

## Perché
Il 09-10/12 main è diventato rosso 5 volte per cause esterne alle PR (test che leggeva la HOME del runner, ai-bridge orfano, route-latency 5,75 vs 5,55 ms su un nodo light, avviso nuovo su `css-what`, test indietro sulla spec). Ogni volta `mainRedStop` ha fermato tutti i land: 1-2 ore di blocco per volta. Una quarantena toglie quel blocco, ma il verifier ha mostrato che una quarantena aperta dal rosso di una PR (o da «il diff non lo raggiunge») nasconde rotture vere: una PR che rompe un test via fixture passava verde.

Stato dell'arte: Google TAP rilancia un test rosso sullo stesso commit e lo segna instabile se passa (~16% dei test ha flakiness, 1,5% dei run); Trunk Flaky Tests e BuildPulse mettono in quarantena solo ciò che è instabile sul ramo principale, con un ticket per test e il test che continua a girare; GitHub merge queue serializza ma non distingue un rosso esterno. Si prende il pezzo minimo: retry sullo stesso albero, prova solo da main, stato versionato, uscita a verdi, tetto che fa rosso.

## Cosa cambia
- **Ingresso solo su main, solo con instabilità provata**: stesso file rosso e poi verde a un retry dello stesso sha di main (`flaky`), oppure rosso su uno sha di main che non lo tocca, verde su uno successivo e di nuovo rosso (`intermittent`, tramite `suspects`). Mai dal primo rosso di una PR: sulle PR un rosso per fixture, config o ambiente resta rosso. `applyEvents` ignora le run non di main; `quarantine-update` gira solo sul push di main.
- **Sulle PR un test in quarantena non è muto**: fino a 3 tentativi; rosso 3 su 3 = PR rossa, verde una volta = passa e lo riporta. Un file che il diff tocca blocca sempre.
- **Uscita sicura**: 5 verdi di fila su main; `quarantine-daily.yml` gira ogni giorno i file in quarantena sulla punta di main, così i verdi arrivano anche senza commit.
- **Tetto che fa male**: oltre 10 voci o 14 giorni il job `quarantine-cap` (push di main) e il giro giornaliero sono rossi. Ogni voce ha un proprietario (ultimo autore del file, poi CODEOWNERS) e una card sul board.
- **Cancelli non-test**: il rosso delle dipendenze resta rosso sulle PR; su main un rosso non raggiunto dal diff è solo un sospetto.
- Regola generica in spec-flow: D10b `check-quarantine` (PR su armonia/spec-flow).

## Barra
`bun test scripts/ci-quarantine.test.ts` (21 test, runner vero): PR che rompe via fixture un test in quarantena resta rossa; sulla PR un flaky è rosso e lo stato non cambia; su main entra ed esce dopo 5 verdi; `alarms` esce 1 oltre il tetto. Mutazione: senza quarantena la stessa run di main è rossa. Ciò che è verde resta verde (`main-ci-watch.test.ts`).

## Rollout
Nessuna modifica al nodo Hetzner. Il ramo `ci-state` nasce al primo evento di main.

## Fuori
- e2e Playwright: già `retries: 2` sulle PR.
- Merge queue e CI a due velocità (altre lane).
