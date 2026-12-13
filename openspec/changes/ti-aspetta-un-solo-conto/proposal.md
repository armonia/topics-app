# Ti aspetta: un solo conto

## Da decidere
Niente per partire: ogni impostazione nuova ha il default di oggi. A lavoro atterrato il proprietario dell'installazione sceglie se accendere `dockCount: 'needs-you'` e, board per board, `reviewerCovers`.

## Perché
Richiesta del 30/11: troppe cose dicono «serve te» e troppi controlli girano intorno alla board.

Misurato il 30/11 su un'installazione vera:
- 26 superfici (Dock, tray, campanella, Piano, board, drawer, push, voci del registro…) mostrano 1.427 righe per 370 cose diverse. Quelle che aspettano davvero una persona sono circa 50. Il Dock ne segna 278.
- La stessa regola («chi aspetta una persona») è riscritta in più posti, sul server e sul client, e il client la applica all'anteprima del testo.
- In 8 giorni sono nate 649 card, 625 da agenti e cron. I commenti automatici sulle card sono stati oltre 2.300 in 7 giorni.
- `scheduled-review` sul server è acceso solo su una board. Su 11 giudizi, 10 li ha passati a una persona.

## Cosa cambia
Una definizione, un elenco, un numero, un revisore:
- **T1** Meno card alla nascita, meno righe di sistema sulla card (assorbe la card 132ad576).
- **T2** Una sola `waitOnPerson` (`shared/waits-on-person.ts`), calcolata dal server sul testo intero, con la classe dichiarata da chi chiede.
- **T3** `GET /api/needs-you`, la campanella «Decidi tu» e il numero contano quell'elenco; «più avanti» in fondo alla colonna (assorbe la card 16f94cc2).
- **T4** Una cosa, una riga: la voce del registro segue la sua card e si chiude con lei.
- **T5** Il revisore del server decide davvero, su ogni board, con la regola di cosa copre.

Ogni impostazione (`ownerNames`, `reservedAskClasses`, `dockCount`, `finishedSeenAfterHours`, `reviewerCovers`) ha un default vuoto o uguale a oggi: nessuna installazione cambia da sola.

## Barra
`specs/acceptance.md`.

## Fuori
- Il contenuto del riassunto inviato fuori da Topics.
- L'ampiezza delle cose che un'installazione tiene in un registro suo.
- Ridisegnare campanella, board o drawer: si riusa ciò che c'è.

## Deciso da me
- **Nessun rifiuto alla nascita finché non è provato.** T1 nasce in modo avviso. Diventa blocco quando i chiamanti mandano `kind`, `blocks` o `source` e il replay sui dati veri non rifiuta card nate da una persona.
- **Il revisore non copre tutto.** `reviewerCovers` di default è vuoto. Con un elenco copre le classi generiche scelte; soldi, persone vere e giudice della CI restano sempre a una persona.
- **Una voce senza `ttl` non scade mai.** Muore da sola solo quella che dichiara una durata, o quando la sua card si chiude.
- **Niente tabella nuova.** Il registro resta il file di oggi; le voci si legano alle card con `taskId`.

## Ordine
T1 e T2 per prime (T1 in modo avviso), poi T3, poi T4, poi T5.
