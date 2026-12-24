# Card autonome: un riconciliatore, senza dipendenza dalle chat

## Perché
Misura 16-23/12 sulle card di una board arrivate a done: 383, di cui 52 (14%) senza chat né persona dopo la partenza (8 senza alcun intervento, 44 con la sola revisione a orario). Interventi sulle altre, dal più frequente: rimando dalla revisione 251, verdetto o approvazione 213, rimessa in coda 78, unione da rilanciare 47, conflitto 45, chiusura a mano 35. La revisione interna passa a una persona 813 esiti su 969, soprattutto interfaccia.

`board-avanza-da-sola` ha curato sette punti fermi, uno per evento. Non basta: ogni porta guarda solo il suo caso, e una card che non rientra in nessuno resta ferma finché qualcuno la spinge.

## Cosa cambia
1. **Riconciliatore.** A ogni giro legge lo stato vero di ogni card aperta (ramo, PR, controlli, coda, agente vivo, macchina, quota) e fa il passo dopo. Guarda lo stato, non l'evento: un riavvio non perde niente. Ogni azione si può ripetere senza danni.
2. **Chi fa ogni passo.** Lavoro, revisione, approvazione e conflitto: `ai`, `person` o `ai_ask` (l'AI fa, poi chiede). Default per board, cambiabile sulla card anche a metà. «La prendo io» ferma il motore senza perdere niente, «Ridalla all'AI» riparte da lì. La card dice sempre a chi tocca.
3. **Revisione dentro il motore**, su ogni consegna, su qualunque macchina, con un revisore diverso dall'autore e prove eseguite.
4. **Rimando con il motivo concreto**; dopo 3 giri uguali cambia agente o modello; poi una sola domanda.
5. **Conflitti e rossi** li risolve chi ha scritto; un rosso delle macchine si rilancia da solo e non rimanda la card.
6. **Card ferma**: sempre un motivo scritto e un'ora di ripresa.
7. **Alla persona** arrivano solo: spesa, pubblico, irreversibile, scelte di prodotto, vista non delegata.
8. **La quota** di card arrivate in fondo da sole si legge in Topics, per board.

## Da dove si parte (codice di oggi)
Il riconciliatore non è un secondo motore accanto a quello che c'è: assorbe le porte esistenti, una per pezzo di lavoro, e ogni porta assorbita sparisce.

| Oggi | Dove | Cosa manca |
| --- | --- | --- |
| Orfani e turni morti | `server/services/task-dispatcher-reconcile.ts` | guarda soprattutto `in_progress` |
| Spazzata di review e land | `sweepAutoLand` in `server/routes/tasks-land.ts` | solo card in review; della fase CI in memoria c'è solo il commit misurato (`tasks-ci-phase.ts:241`) |
| Revisore | `server/services/scheduled-review.ts` | spento di default, salta le card senza barra verde sul commit, passa alla persona i percorsi di `personPlace` senza giudicarli |
| Rimandi | `red-bounce.ts`, `tasks/review-bounce.ts`, `review-ask-classifier.ts` | tetti separati e nessun cambio di agente; i giri uguali si riconoscono solo in casi singoli (stesso commit, `tasks/delivery.ts:86`; stesso rosso, `same-red-redelivery.ts`), senza un conteggio comune |
| Conflitti | `delivery-conflict-gate.ts`, `task-automerge.ts` | |
| Rossi delle macchine | `ci-zero-job-rerun.ts`, rosso ereditato in `red-bounce.ts`, espulsione dalla coda in `merge-queue-ejection.ts` (rosso della card, del runner, test instabile) | casi sparsi, ognuno con la sua regola e il suo tetto |
| Card ferme | `stuck-card.ts` | 60 minuti, una nota, nessuna ora di ripresa |
| Override per card | `auto_merge_intent` | esiste solo per l'unione |

## Barra
Con la stessa query della misura, su 7 giorni dopo l'installazione: almeno l'80% delle card tecniche affidate all'AI arriva a done senza chat né persona. Nessuna card aperta ferma da oltre 30 minuti senza motivo e ora di ripresa. Test del riconciliatore: riavvio a metà di ogni tappa, nessuna azione doppia e nessuna card persa.

## Fuori
- Il motore come processo separato da Topics: è la seconda fase, una card a parte. Qui la decisione resta una funzione pura, così si può spostare.
- Nuovi canali di notifica.
- Allargare ciò che l'AI può decidere oltre il punto 7: `ai` su un passo non delega mai quelle cinque classi.

## Deciso da me
- **Card tecnica**: nessuna delle cinque classi del punto 7 si applica. Le card di interfaccia su una board senza vista delegata non sono tecniche: si contano a parte e il numero si mostra accanto.
- **Default per passo**: tutto `ai`, tranne `approval` che segue l'interruttore di unione automatica della board, così l'installazione non unisce dove oggi non si unisce. `auto_merge_intent` diventa la scelta di `approval` sulla card, non un secondo interruttore.
- **Rilanci di check e unione**: 6 per commit a 10 minuti, come oggi le run senza job (LAND-22, `ci-zero-job-rerun.ts`); poi una domanda.
- **Requisiti cambiati**: KANBAN-REVIEW-BOUNCE-01 e LAND-15 (tetto 3), KANBAN-127 (approvazione per card), BOARD-UNSTICK-01 (60 minuti). Valgono i testi di oggi finché il codice che li sostituisce non atterra.
- **Giri uguali**: stessa causa e stesso oggetto (check, test o rilievo). Un tetto totale di 6 rimandi vale anche per motivi diversi, altrimenti una card che cambia rosso a ogni giro non si ferma mai.
- **`ai_ask` sull'unione**: l'AI prepara il verdetto e l'unione, la persona dice sì.
- **Card ferma sulla persona**: l'ora di ripresa è quella del prossimo promemoria.
- **«La prendo io»** è un blocco a sé, non riscrive le scelte per passo: «Ridalla» ritrova quelle di prima.

## Non verificato
- La query della misura non è nel repository né nella card. Il pezzo 0 la scrive come script e deve riprodurre 52 su 383 sulla stessa finestra prima che qualunque percentuale sia confrontabile.
- Un revisore AI da solo trova circa un terzo dei difetti noti (arXiv 2611.02566, citato nella card, non riletto qui): per questo il verdetto chiede prove eseguite.
- Le altre fonti della card (SPEC di openai/symphony, controller di Kubernetes, Cursor «scaling agents», batch di Mergify) non sono state rilette per questa change.
