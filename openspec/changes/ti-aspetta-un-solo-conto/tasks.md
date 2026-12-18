# Tracce

Lo stato di una traccia lo dice il suo comando in `specs/acceptance.md`, non la casella.

## T1 Meno card alla nascita, meno righe di sistema
- [ ] 1.1 Assorbe la card 132ad576 e la PR #1624 (stesso tema): un cancello solo, e la PR si chiude.
- [ ] 1.2 Il cancello nasce in modo avviso. Diventa 409 solo con il replay a zero rifiuti di card nate da una persona, e quando board-card, board_create, task-sync e gli agenti dei canali mandano `kind`, `blocks` o `source`.
- [ ] 1.3 Righe di sistema: il tetto di indagini solo nel rapporto; «card incompleta» solo come etichetta; «sessioni esterne vive» una per card che si sostituisce; «land rifiutato» una per commit e motivo. Le card «Verifica» passano dallo stesso cancello.

## T2 Una definizione di «aspetta una persona»
- [ ] 2.1 `waitOnPerson` calcolata dal server sul testo intero e mandata come campo della card; la leggono board, filtri, raggruppamenti, conteggi, card-sync, machine-agents, topics-check, auto-land.
- [ ] 2.2 Il nome del proprietario diventa l'impostazione `ownerNames` (default vuoto).
- [ ] 2.3 `human_ask` prende una classe; con `reservedAskClasses` non vuoto una domanda senza classe valida riceve 400. Le domande scritte dal server hanno classe `system`.
- [ ] 2.4 Una review conta per una persona con domanda di classe, riga di attesa, verdetto «persona», oppure oltre il doppio dell'intervallo senza passata. Un parcheggio conta solo se la causa è una persona.
- [ ] 2.5 Tolti: `needsYou` del Piano (nessun client), il chip `parent_review`, la regex di proprietà della domanda dove c'è la classe.

## T3 Un elenco, un numero, «più avanti»
- [ ] 3.1 `GET /api/needs-you`: card di tutte le board, voci del registro e attese di chat, con key, motivo, classe, scadenza, link.
- [ ] 3.2 Impostazione `dockCount` (`lit` | `needs-you`, default `lit`): Dock, tray, PWA e badge del push contano l'elenco.
- [ ] 3.3 `finishedSeenAfterHours` (default 0, cioè mai): un finito senza domanda più vecchio passa a visto; una domanda vera non scade.
- [ ] 3.4 Assorbe la card 16f94cc2: niente piega «più avanti» né orizzonte: i promemoria futuri e le card bloccate stanno in fondo alla colonna, visibili, col chip che dice perché.

## T4 Una cosa, una riga
- [x] 4.1 Una voce che nomina una card aperta riceve `taskId` alla nascita. Nell'elenco vince la card.
- [x] 4.2 La voce si chiude quando la card esce da review o va in done.
- [x] 4.3 `ttl` dichiarato dal produttore e `seenAt` aggiornato a ogni riapertura; senza ttl una voce non scade mai. Le voci di accesso si riuniscono in una.

## T5 Un revisore solo
- [x] 5.1 Il percorso non è una persona: regola di board `reviewerCovers` (default vuota) con le classi che il revisore copre.
- [x] 5.2 Un diff troppo grande si giudica a pezzi o torna all'agente, mai a una persona; una domanda tecnica riceve risposta.
- [x] 5.3 Una board senza barra: merge-tree più giudizio, il land resta un gesto. Una card senza ramo chiude solo con la prova nel thread e mai se il testo tocca persone o soldi.
- [x] 5.4 Ogni esito in tabella (card, commit, esito, motivo).
