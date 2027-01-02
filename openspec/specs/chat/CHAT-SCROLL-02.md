### Requirement: CHAT-SCROLL-02 — Mentre girano comandi la chat non torna mai indietro

Con chi legge in fondo e un turno in corso, il trascritto SHALL muoversi solo in
avanti: nessun comando che si apre, si chiude o si raggruppa da solo, e niente di
ciò che sta sotto l'ultima riga (strisce, riga dei lavori, altezza del campo) lo
riporta giù. In dettaglio:

- la bolla del turno vivo tiene l'altezza più alta che ha raggiunto
  (`useLiveFloor`): lo spazio di un comando finito resta al successivo, e la riga
  del turno non si muove. La misura la chiede anche ogni pin, prima di muovere la
  vista: un'altezza nata e sparita dentro un fotogramma, che il pin ha inseguito,
  è un'altezza raggiunta;
- a turno finito la riga dell'ora nasce subito sotto il testo e lo spazio avanzato, sotto di lei, si
  chiude una volta sola: con un movimento breve (`MOTION.base`, immediato con movimento ridotto) per chi
  legge in fondo, senza spostare niente per chi ha scorso in su. Finito quello, fra la risposta e il
  pannello sopra il campo NON SHALL restare più di una riga vuota. Se il turno non ha lasciato spazio suo e
  sotto c'è al massimo una riga vuota di prima, non si muove niente. Se ne va anche se la colonna cambia
  larghezza o quando la persona clicca dentro la bolla;
- ciò che si accorcia sotto l'ultima riga diventa spazio sotto di essa
  (`useSteadyTail`, lo stesso `--chat-anchor-slack` di CHAT-FOLD-01), che il
  contenuto nuovo riempie prima di muovere la vista; se quello spazio porterebbe
  l'ultima riga nella metà alta della vista non si tiene, e il fondo scende;
- il corpo di un comando aperto da solo (CHAT-TOOL-03) tiene le ultime righe che
  mostrava mentre girava: non passa all'uscita intera per il secondo e mezzo che
  precede la chiusura.

Con chi ha scorso in su la vista NON SHALL muoversi di un punto. Chi parte dal
fondo SHALL potersene andare anche a passi di un punto o due, come un trackpad:
stare vicino al fondo non è esserci tornato (`arrivesAtBottom`), ci si torna
solo scendendo o quando la lista si accorcia fino a chi legge.

MISURA: `npx playwright test tests/e2e/chat-scroll-steady.spec.ts` verde su
Chromium e WebKit: trenta comandi veri (muti, che stampano, che falliscono), ogni
fotogramma dipinto letto. Prima della cura, su Chromium: 244 passi indietro per
1.673 px a 1024 di larghezza, 117 per 1.995 px a 430. Dopo: zero.

#### Scenario: trenta comandi in fondo alla chat
- **GIVEN** una chat in fondo e un turno che lancia trenta comandi di 0-1,4 s
- **WHEN** i comandi partono, stampano, finiscono e si raggruppano
- **THEN** in nessun fotogramma la posizione di scorrimento diminuisce
- **AND** in nessun fotogramma il messaggio che ha aperto il turno scende

#### Scenario: gli stessi comandi con chi legge più su
- **GIVEN** la stessa chat, con chi legge che ha scorso in su
- **WHEN** i trenta comandi girano
- **THEN** la riga che sta leggendo resta ferma in ogni fotogramma

#### Scenario: chi legge risale piano mentre si scrive
- **GIVEN** una risposta che si sta scrivendo e chi legge in fondo
- **WHEN** risale a passi di due punti
- **THEN** la vista non viene riportata giù e si allontana dal fondo

#### Scenario: si risponde a una domanda dopo trenta comandi visti girare
- **GIVEN** un turno finito, seguito dal vivo, e una domanda aperta sotto
- **WHEN** la persona risponde
- **THEN** l'ultima riga resta nella metà bassa della vista in ogni fotogramma

#### Scenario: una risposta corta dopo dei comandi
- **GIVEN** un turno con tre comandi alti e poi una riga di testo, e la vista in fondo
- **WHEN** il turno finisce
- **THEN** la riga dell'ora sta sotto il testo alla distanza di sempre
- **AND** il testo scende una volta sola e mai all'indietro, e sotto resta al massimo una riga vuota

#### Scenario: la stessa fine con chi legge più su
- **GIVEN** lo stesso turno, con chi legge che ha scorso in su
- **WHEN** il turno finisce
- **THEN** ciò che sta leggendo non si sposta
