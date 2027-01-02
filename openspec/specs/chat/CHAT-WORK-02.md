### Requirement: CHAT-WORK-02 — Lo stato di una chat si dice in un posto solo

Il pannello sopra il campo SHALL essere l'unico posto che dice che cosa fa o che cosa aspetta una
chat, in vista anche quando si scorre. Nel testo NON SHALL esserci nessun altro segno del turno in
corso: né sotto la risposta che si scrive, né sotto l'ultimo messaggio, né un'etichetta che segue.
A risposta finita la riga di riepilogo del messaggio (ora, durata, token) resta al suo posto.
Un turno fermo su una domanda ha già quella riga, come un messaggio finito (CHAT-WAIT-01).

- La prima riga SHALL dire UNA cosa sola: segno, frase, da quanto o fino a quando.
  - turno aperto: che cosa fa («Scrive e lancia look.mjs»), «Scrive la risposta» o «Ragiona», col tempo;
  - turno fermo su una domanda, o domanda aperta a turno chiuso: «Aspetta la tua risposta», in ambra e senza tempo;
  - turno chiuso: che cosa si aspetta, col nome e, se noto, fino a quando («Aspetta 2 agenti»,
    «Aspetta: PR #12», col link, «fino alle 03:00», «Riprende alle 02:55»);
  - altrimenti se è finita («Finita», con «Archivia») o perché è ferma («Ferma: nessuno al lavoro», con «Riprendi»).
- Il segno SHALL essere quello della tabella unica (LAYOUT-51), lo stesso della riga nella colonna: la campanella se chiede da
  ferma, i quadratini che si muovono con un turno o un comando della chat in corso, la clessidra se aspetta altro, agenti compresi.
  Se aspetta per nome la persona dell'app SHALL dire «Ti chiede: …». Un turno finito in questa finestra è finito: l'elenco del server
  letto un attimo prima NON SHALL riportare la riga a «Ragiona».
- Chi segue la chat al posto della persona si dice intero dove ci sta («Non aspetta te: la segue Gioco»), e «La segue Gioco»
  dove la riga è stretta (container query, mai una misura in JS). Se neanche così ci sta, i conti a destra cedono prima di una sua
  lettera. Intero resta nel suggerimento e per chi ascolta.
- Un'attesa su un file di questo computer SHALL dirsi con ciò che l'agente ha dichiarato di aspettare («Aspetta: fine del calcolo
  delle prove»), nella chat e nella colonna; se non l'ha dichiarato la colonna dice «Aspetta la fine di un lavoro su questo
  computer». Il nome del file non è un motivo.
- Se non è scritto da nessuna parte che cosa si aspetta SHALL dire «In attesa», mai un testo inventato.
- La seconda riga, più quieta, SHALL esserci solo se accanto alla chat lavora qualcuno: i nomi di agenti,
  comandi e attese non già detti nella prima, tagliati e scorribili al passaggio, la pagina che un agente
  usa («usa example.com»), e a destra i conti (agenti, attese, server, passi, file).
- Una domanda che non ferma il turno SHALL stare nella seconda riga, e solo se è fuori vista.
- Token e quota SHALL stare a destra della prima riga, quieti, mai in denaro per un abbonamento; dove
  la chat è stretta cedono il posto. Come si sommano sta nel suggerimento.
- Il dato SHALL essere il verdetto del server (`CloseState`), l'elenco dei lavori e il messaggio in corso,
  mai il testo di un messaggio (`client/src/components/Chat/ChatStatusPanel.tsx`, `turnNow.ts`).
- Una chat con agenti o attese in corso NON SHALL dirsi ferma né finita. Il pannello NON SHALL ripetere il
  titolo dell'obiettivo. Con l'elenco aperto NON SHALL ripetere i conti che stanno lì accanto.
- Il pannello SHALL essere alto al massimo 48 punti. Quando entra, esce o cambia righe SHALL salire
  sull'aria in fondo alla chat: il campo e il testo NON SHALL muoversi né restare coperti in fondo.
  «Torna in fondo» gli sta sopra. Il pannello NON SHALL avere fondo né bordo: è una riga della chat, e il testo che
  scorre finisce sopra di lui. NON SHALL spuntare dietro il pannello né fra il pannello e il campo. Il tempo che passa NON SHALL ridisegnare altro che il tempo.
- Senza niente da dire NON SHALL esserci: ne resta un respiro, al massimo 12 punti. Con qualcosa da aprire
  e niente da dire si vede solo l'icona che apre l'elenco.
- Tutto il pannello SHALL aprire l'elenco (CHAT-WORK-01), tranne i link e i bottoni che contiene.
- «Rispondi» porta al permesso che ferma l'agente, anche se la chat è scorsa e la richiesta non è ancora
  disegnata, col fuoco sulla richiesta e mai su un suo pulsante; se no alla domanda, o al campo, e c'è solo se la domanda non è già a schermo. «Riprendi» manda un
  messaggio alla chat. Se il lavoro lasciato in corso tace da troppo lo dice («nessuna notizia da 25 min»).
- Sul telefono, nella chat davanti, l'avviso di sistema SHALL essere un segno fra i conti del pannello, che al
  tocco apre la spiegazione di sempre, e non una fascia che lo copre. Senza pannello resta la fascia, sopra il
  campo e senza coprire testo. Nella colonna non cambia.
- Un messaggio rimasto senza risposta lo dice l'avviso del campo, con «Riprova»: il pannello NON SHALL ripeterlo.
- Con la tastiera del telefono aperta di lato il pannello lascia il posto al campo.

#### Scenario: al lavoro con due agenti, scorsa verso l'alto
- **GIVEN** un turno aperto su un comando e due agenti al lavoro
- **WHEN** si scorre verso l'alto
- **THEN** il pannello dice il comando col tempo, sotto i nomi dei due agenti, e niente altro a schermo dice lo stato

#### Scenario: il turno finisce e gli agenti continuano
- **WHEN** il turno si chiude con due agenti al lavoro
- **THEN** il pannello dice «Aspetta 2 agenti»
- **AND** il testo e il campo non si sono mossi

#### Scenario: la chat aspetta una mail e l'elenco è chiuso
- **GIVEN** un'attesa aperta per una mail, a 375 di larghezza
- **THEN** il pannello dice da chi aspetta la mail e fino a quando, con l'ora intera

> Prove: `tests/e2e/chat-status-panel.spec.ts`, `client/src/components/Chat/ChatStatusPanel.test.tsx`.
