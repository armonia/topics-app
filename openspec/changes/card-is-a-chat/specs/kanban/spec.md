## ADDED Requirements

### Requirement: KANBAN-150 — Una card ha una chat stabile

Una card SHALL avere al più una chat sua (`tasks.topic_id`). Una volta scritta, quella chat SHALL restare la stessa attraverso le rimesse in coda, i nuovi giri e la chiusura. Le chat dei giri precedenti SHALL restare apribili dalla chat della card. Una card storica senza chat SHALL aprirsi come chat di sola lettura fatta del suo thread, e nessuna chat vuota SHALL essere creata per lei.

#### Scenario: rimessa in coda
- **GIVEN** una card in lavorazione con la sua chat
- **WHEN** la card torna in todo e riparte
- **THEN** la card ha la stessa chat di prima e la conversazione del primo giro si legge ancora

#### Scenario: card fatta
- **GIVEN** una card fatta che aveva una chat
- **WHEN** la persona la apre dalla board
- **THEN** legge la conversazione con l'agente, non solo i commenti

#### Scenario: card storica senza chat
- **GIVEN** una card fatta senza nessuna chat collegata
- **WHEN** la persona la apre
- **THEN** legge il suo thread come chat di sola lettura e nessuna chat nuova esiste

### Requirement: KANBAN-151 — L'ok della persona detto nella chat della card conta

Su una card in review, un sì semplice scritto nella chat della card da una persona dell'organizzazione, dopo l'entrata in review, SHALL valere quanto lo stesso sì scritto come commento, e il server SHALL registrarlo come commento della persona legato al messaggio. Un altro testo SHALL far tornare la card in lavorazione con un solo turno. Un sì di un agente o di un ospite SHALL NOT valere come ok.

#### Scenario: ok in chat
- **GIVEN** una card in review che aspetta l'ok a vista
- **WHEN** la persona scrive «ok» nella chat della card
- **THEN** la card prosegue verso il land come dopo un commento «ok», e il commento della persona porta l'id del messaggio

#### Scenario: ok scritto da un agente
- **GIVEN** la stessa card
- **WHEN** un agente scrive «ok» nella chat della card
- **THEN** la card resta in review e nessun commento della persona viene scritto

#### Scenario: parere in chat
- **GIVEN** la stessa card
- **WHEN** la persona scrive «sposta il bottone a destra» nella chat della card
- **THEN** la card torna in lavorazione e l'agente riceve un solo turno

### Requirement: KANBAN-152 — Una risposta a una domanda con le card allegate vale come ok su quelle card

Una domanda per la persona (`ask_user_question`) SHALL poter portare gli id di card della board di chi la fa. La risposta della persona, firmata dalla sua richiesta, SHALL scrivere su ognuna di quelle card un commento della persona con la risposta, legato al messaggio, che i cancelli leggono come ogni altro commento. Un id di un'altra board SHALL essere rifiutato quando si fa la domanda. Un «ok» libero in una chat che non è quella della card SHALL NOT valere su nessuna card.

#### Scenario: smistare le review in chat
- **GIVEN** un coordinatore che chiede «queste tre card vanno su main?» con i loro id
- **WHEN** la persona risponde «ok»
- **THEN** ognuna delle tre card ha il commento «ok» della persona legato a quella risposta

#### Scenario: ok libero altrove
- **GIVEN** una chat di coordinamento senza domanda con card
- **WHEN** la persona scrive «ok»
- **THEN** nessuna card riceve un commento

### Requirement: KANBAN-153 — Un ok d'agente su una card in review è rifiutato, non letto come parere

Quando un commento scritto con la firma di un agente è un sì semplice su una card in review, la rotta SHALL rispondere 409 con una spiegazione leggibile, e SHALL NOT salvare il commento, cambiare lo stato della card o risvegliare un agente.

#### Scenario: ok dal pannello browser
- **GIVEN** una card in review
- **WHEN** arriva il commento «ok» con firma `agent:unknown`
- **THEN** la risposta è 409, la card resta in review e nessun agente riparte

### Requirement: KANBAN-154 — La firma della persona non si fabbrica da un processo locale

Una scrittura SHALL essere firmata come persona solo se porta una credenziale di persona: il cookie di un dispositivo associato o la credenziale della shell desktop. Il segno dell'interfaccia da solo SHALL NOT bastare. Un processo agente SHALL partire senza la credenziale della shell nel suo ambiente.

#### Scenario: curl locale col segno dell'interfaccia
- **GIVEN** una richiesta dal loopback con `X-Topics-Action-Origin: interface` e nessuna credenziale
- **WHEN** scrive un commento o un messaggio in chat
- **THEN** la firma è `agent:unknown`

#### Scenario: la shell desktop
- **GIVEN** una richiesta della shell desktop con la sua credenziale
- **WHEN** scrive «ok» su una card in review
- **THEN** la firma è della persona e l'ok conta

### Requirement: KANBAN-155 — Ogni giro della card continua nella sua chat

Quando una card con una chat riparte, il dispatcher SHALL lanciare il giro in quella chat, con il contesto del modello ripartito da zero e un segno «giro nuovo» visibile nella chat. Il kickoff SHALL apparire come messaggio di sistema, non come messaggio della persona. Ogni tentativo parallelo SHALL essere una chat figlia della chat della card.

#### Scenario: secondo giro
- **GIVEN** una card con la chat C, rimessa in coda
- **WHEN** il dispatcher la rilancia
- **THEN** il giro gira in C, il provider parte senza la sessione precedente e C mostra il segno del giro nuovo

### Requirement: KANBAN-156 — Una chat può avere uno stato, e la sidebar lo mostra

Una persona, o la sessione di quella stessa chat, SHALL poter dare uno stato di lavoro a una chat esistente, e la chat SHALL diventare la card di quel lavoro. Una chat con uno stato aperto SHALL comparire nella sidebar sotto la chat che l'ha aperta, o sotto il progetto, con il suo stato. Una chat con lo stato fatto o archiviato SHALL restare solo sulla board. I sotto-agenti senza stato SHALL restare nella loro fisarmonica.

#### Scenario: dare uno stato a una chat
- **GIVEN** una chat di progetto senza stato
- **WHEN** la persona sceglie «Dai uno stato» e mette todo
- **THEN** la board mostra una card che apre quella chat, e la sidebar la mostra col chip todo

#### Scenario: stato da un'altra sessione
- **GIVEN** una chat C1 e un agente nella chat C2
- **WHEN** l'agente chiama `create_task` con `chat_id` = C1
- **THEN** la chiamata è rifiutata

### Requirement: KANBAN-157 — Aprire una card apre la sua chat

Dalla board, una card con una chat SHALL aprire quella chat con la banda dello stato in alto (stato, barra, CI, decisione di review e land). I commenti e le consegne della card SHALL leggersi nella chat come righe di sistema, nello stesso ordine del drawer di oggi.

#### Scenario: card in review
- **GIVEN** una card in review con la sua chat
- **WHEN** la persona la apre dalla board
- **THEN** vede la chat con la banda della review e i bottoni di decisione
