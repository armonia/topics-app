## ADDED Requirements

### Requirement: KANBAN-RECON-01 — Il riconciliatore decide dallo stato, non dall'evento

A ogni giro il server SHALL leggere per ogni card aperta lo stato vero (ramo, PR, controlli, coda, turno vivo, macchina, quota) e SHALL decidere al massimo un passo successivo con una funzione pura di quello stato. Un fatto che non si riesce a leggere SHALL valere «non so» e SHALL NOT far scattare un'azione distruttiva. Solo il server primario SHALL eseguire azioni.

#### Scenario: evento perso
- **GIVEN** una consegna il cui evento di fine turno non è mai arrivato
- **WHEN** parte il giro successivo
- **THEN** la card riceve il passo che il suo stato chiede

#### Scenario: fatto non leggibile
- **GIVEN** git non risponde sullo stato del ramo
- **WHEN** il riconciliatore valuta la card
- **THEN** non rimanda, non unisce e scrive il motivo con un'ora di ripresa

### Requirement: KANBAN-RECON-02 — Ogni azione si può ripetere senza danni

Ogni azione SHALL avere una chiave (card, passo, commit, numero del giro) scritta nel database prima dell'effetto. Dopo un riavvio il riconciliatore SHALL verificare sullo stato se l'effetto c'è già prima di rifarlo. Nessuna coda di lavoro SHALL vivere solo in memoria.

#### Scenario: riavvio a metà di ogni tappa
- **GIVEN** un riavvio tra la scrittura della chiave e l'esito, per ognuna di: avvio agente, misura dei controlli, revisione, rimando, rilancio CI, rifacimento base, unione, chiusura
- **WHEN** il server riparte
- **THEN** l'effetto avviene esattamente una volta e nessuna card resta senza passo successivo

### Requirement: KANBAN-RECON-03 — Per ogni passo si sceglie chi lo fa

I passi `work`, `review`, `approval`, `conflict` SHALL avere un responsabile tra `ai`, `person`, `ai_ask`. La board SHALL avere un default per passo e la card SHALL poterlo cambiare in qualunque momento; la scelta della card vince. Un cambio SHALL valere dal giro successivo senza perdere ramo, commit, file non committati o thread.

#### Scenario: la persona approva, il resto è AI
- **GIVEN** una board con `approval = person`
- **WHEN** la revisione AI passa
- **THEN** la card aspetta la persona e non viene unita

#### Scenario: cambio a metà
- **GIVEN** una card con `review = person` in attesa di revisione
- **WHEN** la persona imposta `review = ai`
- **THEN** il giro successivo avvia il revisore sul commit consegnato

#### Scenario: classi riservate
- **GIVEN** tutti i passi su `ai`
- **WHEN** la consegna comporta spesa, pubblico, irreversibile, scelta di prodotto o vista non delegata
- **THEN** decide una persona

### Requirement: KANBAN-RECON-04 — «La prendo io» e «Ridalla all'AI»

«La prendo io» SHALL fermare ogni azione automatica sulla card, chiudendo l'eventuale turno vivo senza toccare il ramo né i file. «Ridalla all'AI» SHALL ripartire dallo stato trovato, compresi i commit e i commenti della persona, che l'agente SHALL ricevere nel kickoff. La card SHALL mostrare sempre a chi tocca, per quale passo, perché e da quando.

#### Scenario: presa durante un turno
- **GIVEN** un agente al lavoro con file non committati
- **WHEN** la persona preme «La prendo io»
- **THEN** il turno si ferma, i file restano e il riconciliatore non fa più nulla sulla card

#### Scenario: restituita dopo un commit della persona
- **GIVEN** una card presa, su cui la persona ha aggiunto un commit
- **WHEN** preme «Ridalla all'AI»
- **THEN** il passo successivo parte da quel commit

### Requirement: KANBAN-RECON-05 — Ogni consegna ha una revisione, con prove eseguite

Con `review` su `ai` o `ai_ask`, ogni consegna SHALL avere una revisione sul commit consegnato, da qualunque macchina arrivi, fatta da un modello e una sessione diversi dall'autore. Il verdetto SHALL citare almeno una prova eseguita (comando ed esito). Una consegna che tocca un percorso riservato alla vista SHALL essere comunque revisionata per il resto, e alla persona SHALL arrivare solo la domanda sulla vista, con le immagini. Un revisore che non risponde SHALL dare «non misurata» con ripresa, mai un ok.

#### Scenario: consegna di un nodo
- **GIVEN** un ramo consegnato da un'altra macchina
- **WHEN** la card entra in review
- **THEN** il revisore gira su un checkout di quel commit

#### Scenario: verdetto senza prove
- **GIVEN** un verdetto ok senza alcun comando eseguito
- **WHEN** viene registrato
- **THEN** non vale come revisione

### Requirement: KANBAN-RECON-06 — Il rimando porta il motivo, e i giri uguali hanno un tetto

Un rimando SHALL dare all'agente il motivo concreto (check e log, test, file in conflitto o rilievo). Dopo 3 rimandi con la stessa causa e lo stesso oggetto il giro successivo SHALL usare un agente o un modello diverso. Se anche così la causa non cambia, o dopo 6 rimandi in tutto, SHALL essere posta una sola domanda alla persona e nessun altro rimando. Il conteggio SHALL sopravvivere a un riavvio.

#### Scenario: tre rossi uguali
- **GIVEN** lo stesso test rosso per 3 consegne
- **WHEN** si decide il quarto giro
- **THEN** parte con un altro modello e con la storia dei tre tentativi

#### Scenario: una domanda sola
- **GIVEN** una card che ha esaurito il tetto
- **WHEN** passano altri giri
- **THEN** la domanda aperta resta una

### Requirement: KANBAN-RECON-07 — Conflitti a chi ha scritto, rossi delle macchine rilanciati

Con `conflict = ai`, un ramo che non si unisce SHALL tornare all'agente che l'ha scritto. Un rosso che non dipende dal codice (CI senza job, runner perso, memoria, tempo scaduto, rosso ereditato dal ramo principale) SHALL essere rilanciato dal server con un tetto e SHALL NOT contare come rimando. Un'unione fallita per cause esterne SHALL essere rilanciata dal server.

#### Scenario: runner perso
- **GIVEN** un check fallito perché la macchina è caduta
- **WHEN** il riconciliatore lo legge
- **THEN** rilancia il check e la card non cambia colonna

#### Scenario: main si è mosso
- **GIVEN** un'unione respinta perché il ramo principale è avanzato
- **WHEN** il ramo si riunisce senza conflitti
- **THEN** il server rilancia l'unione senza persona

### Requirement: KANBAN-RECON-08 — Nessuna card ferma senza motivo e ora di ripresa

Ogni card aperta che non ha un passo in corso SHALL avere un motivo leggibile e un'ora di ripresa, scritti entro 30 minuti. All'ora di ripresa il riconciliatore SHALL rivalutarla. Una causa sconosciuta SHALL essere scritta come tale, con ripresa.

#### Scenario: coda piena
- **GIVEN** una card in todo senza posto libero da 30 minuti
- **WHEN** passa il giro
- **THEN** mostra il motivo e quando si riprova

### Requirement: KANBAN-RECON-09 — La quota di card arrivate da sole si legge per board

Topics SHALL mostrare per ogni board, sugli ultimi 7 giorni, quante card tecniche affidate all'AI sono arrivate a done senza interventi di una persona o di una chat dopo la partenza, sul totale. Le card con un passo su `person` o mai prese in mano SHALL stare fuori dal totale e SHALL essere contate a parte, come quelle non tecniche. Ogni intervento SHALL essere classificato: rimando, approvazione, rimessa in coda, rilancio dell'unione, conflitto, chiusura a mano.

#### Scenario: card presa a metà
- **GIVEN** una card su cui è stato premuto «La prendo io»
- **WHEN** arriva a done
- **THEN** non entra né al numeratore né al denominatore
