### Requirement: CHAT-WORK-02 — Una riga dice che cosa succede o che cosa serve

Sopra il campo SHALL esserci una riga sola, alta al massimo 44 punti, che dice in quest'ordine:
che cosa serve alla persona («Aspetta 2 tue risposte»), chi è al lavoro («4 agenti al lavoro»),
che cosa si aspetta («Aspetta: PR #12», col link), se è finita («Finita», con «Archivia»), perché
è ferma («Ferma: nessuno al lavoro», con «Riprendi»).

- Il dato SHALL essere il verdetto del server (`CloseState`) e l'elenco dei lavori, mai il testo
  di un messaggio (`standingOf`, `client/src/state/chatStanding.ts`).
- Una chat con agenti o attese in corso NON SHALL dirsi ferma né finita.
- Di un'attesa di una mail o di un fatto di questo computer la riga SHALL dire chi o cosa si
  aspetta e fino a quando, anche a pannello chiuso e dalla stessa lettura dei banner. Se un posto
  solo non basta (agenti al lavoro, una domanda alla persona, una seconda attesa) SHALL contarla: non
  sparisce mai. «Annulla» sta nel pannello, a un tocco.
- La riga NON SHALL ripetere il titolo dell'obiettivo. Col pannello aperto NON SHALL ripetere i
  conti che stanno lì accanto.
- Senza niente da dire NON SHALL esserci una riga: né in corso, né un'attesa, né una domanda, né una
  fine dichiarata. A riposo ne resta solo un respiro, al massimo 12 punti. Quando la riga entra
  sale sopra l'aria in fondo alla chat, opaca: il campo e il testo che si sta leggendo NON SHALL
  muoversi. Il tasto «torna in fondo» e la riga del turno le stanno sopra. Una chat che non ha detto se ha finito non è una notizia.
- Il pannello SHALL aprirsi da lì solo se ha contenuto. Con contenuto e niente da dire si vede solo
  l'icona che lo apre.
- Se la domanda è intera a schermo la riga NON SHALL ripeterla: dice che altro succede, o niente.
  Fuori vista resta ambra e «Rispondi» porta alla domanda.
- La riga dice anche se il lavoro lasciato in corso tace da troppo («nessuna notizia da 25 min») e
  se la chat sta per riprendere da sola.
- «Riprendi» manda un messaggio alla chat. «Rispondi» porta alla domanda, o al campo.
- Con la tastiera del telefono aperta di lato la riga lascia il posto al campo.

#### Scenario: l'obiettivo è aperto e gli agenti lavorano
- **GIVEN** una chat che aspetta solo il suo obiettivo, con 4 agenti al lavoro
- **THEN** la riga dice «4 agenti al lavoro», non «Ferma»

#### Scenario: la chat aspetta una mail e il pannello è chiuso
- **GIVEN** un'attesa aperta per una mail, a 375 di larghezza
- **THEN** la riga dice da chi aspetta la mail e quando scade, con l'ora intera
