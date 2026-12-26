# Il tasto «Archivia la chat» si basa sui fatti

## Perché
Il tasto compare solo se l'ultimo messaggio contiene una frase letterale. Su 270 chat aperte aggiornate negli ultimi 14 giorni (escluse quelle delle card) compare 0 volte: 25 dicono «non chiuderla», 245 non dicono niente. Il giudizio resta fermo all'ultimo messaggio, quindi una pull request unita o una card finita non lo cambiano, e chi legge non sa cosa si aspetta. La stessa frase aveva tre lettori con regole diverse.

## Cosa cambia
- **Uno stato solo, calcolato sul server** (`shared/close-state.ts`, `server/close-state/`): chiudibile solo con una prova, in attesa con l'elenco, «non ha detto se ha finito», al lavoro. Arriva al client come dato e si aggiorna dal vivo.
- **L'agente dichiara come dato** con `declare_close_state` (nuovo: `close_goal` pretende un obiettivo aperto, `wait_for_pr` sveglia la chat, nessuno dei due dice «si può chiudere»).
- **Le attese su pull request, card e orario si sciolgono da sole**, quelle su una persona no.
- **Un lettore solo della frase** (`shared/close-phrase.ts`) al posto di `shared/close-ready.ts`, `saysFinished` e `server/lib/close-claim.ts`.
- **Passaggio di consegne**: se un'altra chat aperta segue già le stesse attese, la riga propone di passargliele e archiviare, con «Annulla».
- **L'archiviazione automatica** chiede sempre qualcuno che lo abbia detto, nessun fatto pendente e, se l'installazione ha un hook di fine turno, che il giro dell'hook dichiarato `endOfWork` in `hooks.json` sia finito bene dopo quella frase.

## Scelte
- Una card ferma in backlog trattiene una chat muta, non una che si è detta chiudibile: gli agenti aprono idee in backlog di continuo, nessuno ci lavora, e `card-outcome-wake.ts` già non le conta come in corso.
- Il passaggio di una card scrive `origin_topic_id`, che decide chi viene svegliato e non dà poteri di chiusura; `created_by_topic_id` non si tocca.
- La riga delle attese in background tace quando questa nomina già le stesse cose.

- Il silenzio non vale «chiudibile»: su 26 chat lette 6 dicevano cose come «mi serve l'email del vecchio account». Hanno uno stato loro, `undeclared`, invece di altre frasi da riconoscere.
- Una dichiarazione vale per ciò che c'era quando è stata fatta: una persona, un risveglio, un altro hook o un turno morto la fanno decadere.
- Il giro di fine lavoro si riconosce da un campo esplicito della configurazione dell'hook, non dal nome né dal testo: con hook `turn-end` e nessuno dichiarato, niente si archivia da solo.
- Un hook che gira e non chiede niente, scade o non parte lascia solo una riga di log: si legge «non risulta fatto» e la chat resta aperta.

## Fuori
Restyling della chat, altre schermate, archiviazione delle chat arretrate.

## Barra
`bun test server/close-state shared/close-phrase.test.ts server/services/finished-session-archive.test.ts` e `tests/e2e/chat-close-button.spec.ts`. Requisiti: CHAT-CLOSE-02, CHAT-CLOSE-03, CHAT-CLOSE-04, TOPIC-DONE-01, HOOKS-04.
