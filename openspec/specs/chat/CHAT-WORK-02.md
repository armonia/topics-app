### Requirement: CHAT-WORK-02 — Una riga dice che cosa succede o che cosa serve

Sopra il campo SHALL esserci una riga sola, alta al massimo 44 punti, che dice in quest'ordine:
che cosa serve alla persona («Aspetta 2 tue risposte»), chi è al lavoro («4 agenti al lavoro»),
che cosa si aspetta («Aspetta: PR #12», col link), se è finita («Finita», con «Archivia»), perché
è ferma («Ferma: nessuno al lavoro», con «Riprendi»).

- Il dato SHALL essere il verdetto del server (`CloseState`) e l'elenco dei lavori, mai il testo
  di un messaggio (`standingOf`, `client/src/state/chatStanding.ts`).
- Una chat con agenti o attese in corso NON SHALL dirsi ferma né finita.
- La riga NON SHALL ripetere il titolo dell'obiettivo. Col pannello aperto NON SHALL ripetere i
  conti che stanno lì accanto.
- Senza niente da dire il suo posto resta, vuoto: il testo sopra non si muove.
- «Riprendi» manda un messaggio alla chat. «Rispondi» porta alla domanda, o al campo.
- Con la tastiera del telefono aperta di lato la riga lascia il posto al campo.

#### Scenario: l'obiettivo è aperto e gli agenti lavorano
- **GIVEN** una chat che aspetta solo il suo obiettivo, con 4 agenti al lavoro
- **THEN** la riga dice «4 agenti al lavoro», non «Ferma»
