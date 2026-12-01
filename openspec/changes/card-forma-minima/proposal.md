# La card ha la sua forma minima

## Perché (misurato il 01/12/2026, ultimi 14 giorni, tutte le board)
Una card ha senso se dice quattro cose: il lavoro (titolo), come si vede che è finito (**barra**), di chi è, come si chiude. La barra è l'unica che si scrive e poi si perde.
- **Chi lavora la card non la legge.** `buildKickoff` non contiene `tasks.bar` (kickoff eseguito con un valore sentinella: titolo e descrizione escono, la barra no). `get_task` per l'agente stampa titolo, sotto-task e commenti, senza barra e senza descrizione (`server/mcp/board-tools.ts`, `callGetTask`). La barra sta solo nel JSON HTTP.
- **Chi guarda la card non la legge.** Il client dichiara il campo (`client/src/lib/board.ts`) e nessun componente ne mostra il testo: si vede solo il chip «incompleta» quando manca.
- **Nessuna decisione la usa.** L'unico lettore con logica è `agentCardGaps`, che conta se manca. Fra le card radice aperte da agenti, 680 su 822 (83%) nascono senza.
- **Struttura senza lettori.** `task_dependencies`, `scheduled_cards` e `scheduled_card_instances` hanno 0 righe e nessun riferimento vivo: la dipendenza vera è `blocked_by_task_id`, le programmate stanno in `scheduled_jobs`.

## Cosa cambia
- **T1. La barra arriva a chi lavora.** Se la card ha una barra, il kickoff la mostra accanto alla descrizione, incorniciata come dato; `get_task` e `get_global_task` la stampano, e a un nodo arriva dentro la descrizione, che è tutto ciò che riceve. Con la barra arriva anche **cosa farne**: provarla prima di consegnare, riportarne l'esito, dire non misurato ciò che lì non si può misurare. Senza barra, le uscite restano uguali a oggi.
- **T2. La barra si vede.** Il drawer mostra il testo della barra prima della descrizione, e una persona può scriverla; in review sta anche accanto ai bottoni che decidono. Chi legge la trova come «Finita quando»: «barra», nella board, vuol dire già i controlli automatici.
- **T3. Via le tabelle morte.** Una migration toglie le tre tabelle.

## Fuori
- **Obbligare la barra**, alla nascita o alla consegna: vedi «Non ancora specificato».
- La nascita delle card (132ad576), le card in «più avanti» (16f94cc2), i commenti automatici, il revisore e gli altri controllori: sono di altri lavori in corso.
- `done_actor`, dispatch, tentativi, colonne di `tasks`.

## Barra
I comandi di `specs/acceptance.md`, ognuno con la sua mutazione. Ciò che è verde resta verde: typecheck, lint, deadcode, `test:touched`.

## Non ancora specificato
- **Se la barra vada pretesa.** Le 132 card radice chiuse con barra tornano dalla review 1,00 volte, le 361 senza 1,94. Ma quasi tutta la differenza sta in chi apre la card: dentro `agent:api` è 1,52 (42 card) contro 1,96 (341), p 0,42; dentro `agent:session` 0,87 (67) contro 1,00 (5), p 0,87 (permutazione, 10.000 giri). Non c'è prova che la barra riduca i ritorni, e oggi nessuno la legge. Si rimisura dopo T1, allo stesso modo: un cancello si propone solo se la differenza regge dentro lo stesso apritore.
- **Chi chiude davvero.** Delle 606 chiusure con `done_actor = 'human'`, nessuna porta l'origine dell'interfaccia (597 `api`, 7 `system`, 2 vuote). `reviewDecision` approve scrive `human` a codice fisso, e i gate di riapertura e di land leggono quel campo. Non prova che nessuna persona chiuda dalla UI: un click su «Landa» chiude come `system` e non registra l'origine.
- **Due date per lo stesso fatto**: 114 delle 199 card datate hanno `due_date` uguale a `scheduled_at`.
- **Colonne mai valorizzate**: 22 su 123 nelle card del periodo. Alcune servono a funzioni nuove, `fingerprint` serve a 132ad576: ognuna va provata prima di toglierla.

## Deciso da me
- Prima si fa arrivare la barra, poi si misura, poi semmai si pretende: un obbligo su un campo che nessuno legge è burocrazia.
- La barra nel kickoff è dato della card, con la stessa cornice della descrizione contro le istruzioni iniettate.
- T3 tocca solo le tabelle a 0 righe senza lettori; `task_shares` ha 1 riga e resta.
