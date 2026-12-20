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

#### Scenario: card che riusa la chat della bloccante
- **GIVEN** una card B che riusa il contesto della card A che la bloccava
- **WHEN** B parte
- **THEN** A tiene la sua chat e B non prende la chat di A come sua

#### Scenario: card storica senza chat
- **GIVEN** una card fatta senza nessuna chat collegata
- **WHEN** la persona la apre
- **THEN** legge il suo thread come chat di sola lettura e nessuna chat nuova esiste

### Requirement: KANBAN-151 — L'ok della persona detto nella chat della card conta

Su una card in review, un sì semplice scritto dal composer nella chat della card da una persona dell'organizzazione, dopo l'entrata in review, SHALL valere quanto un commento «ok», registrato come commento della persona legato al messaggio. La firma SHALL NOT cambiare la classificazione del turno. Un altro testo della persona SHALL far tornare la card in lavorazione con un solo turno.

#### Scenario: ok dal composer
- **GIVEN** una card in review che aspetta l'ok a vista
- **WHEN** la persona scrive «ok» nel composer della chat della card
- **THEN** la card prosegue verso il land come dopo un commento «ok», e il commento della persona porta l'id del messaggio

#### Scenario: parere in chat
- **GIVEN** la stessa card
- **WHEN** la persona scrive «sposta il bottone a destra» nella chat della card
- **THEN** la card torna in lavorazione e l'agente riceve un solo turno

#### Scenario: progetto in pausa
- **GIVEN** un progetto in pausa
- **WHEN** la persona scrive nel composer di una sua chat
- **THEN** il turno parte, come oggi

### Requirement: KANBAN-158 — Nella chat di una card solo un messaggio firmato da una persona muove lo stato

Un messaggio che un agente scrive nella chat di una card (anche con `send_chat_message`, «as the user») SHALL restare un parere per l'agente della card, e SHALL NOT muovere lo stato della card né scrivere un commento della persona. Se è un sì su una card in review, la rotta SHALL rispondere 403. Un sì di un ospite SHALL NOT valere come ok.

#### Scenario: ok scritto da un agente
- **GIVEN** una card in review
- **WHEN** un agente scrive «ok» nella chat della card
- **THEN** la risposta è 403, la card resta in review e nessun commento della persona viene scritto

#### Scenario: parere d'agente
- **GIVEN** la stessa card
- **WHEN** un agente scrive «rifai il test» nella chat della card
- **THEN** la card resta in review

### Requirement: KANBAN-152 — Una risposta a una domanda con le card allegate vale come ok su quelle card

Una domanda per la persona (`ask_user_question`) SHALL poter portare gli id di card della board di chi la fa, anche di card che girano su un nodo. La risposta della persona, firmata dalla sua richiesta, SHALL scrivere su ognuna di quelle card un commento della persona con la risposta, legato al messaggio. Un id di un'altra board SHALL essere rifiutato quando si fa la domanda. Un «ok» libero in una chat che non è quella della card SHALL NOT valere su nessuna card.

#### Scenario: smistare le review in chat
- **GIVEN** un coordinatore che chiede «queste tre card vanno su main?» con i loro id, una delle quali gira su un nodo
- **WHEN** la persona risponde «ok»
- **THEN** ognuna delle tre card ha il commento «ok» della persona legato a quella risposta

#### Scenario: ok libero altrove
- **GIVEN** una chat di coordinamento senza domanda con card
- **WHEN** la persona scrive «ok»
- **THEN** nessuna card riceve un commento

### Requirement: KANBAN-153 — Un ok d'agente su una card in review è rifiutato, non letto come parere

Quando un commento scritto con la firma di un agente è un sì semplice su una card in review, anche su una card che gira su un nodo, la rotta SHALL rispondere 403 `agent_ok_refused` (la guardia di LAND-24, una sola), e SHALL NOT salvare il commento, cambiare lo stato della card o risvegliare un agente. Le eccezioni sono quelle di LAND-24: una domanda aperta sulla card (il sì è la risposta), una nota `quiet` (si salva come annotazione e non muove la card), una sotto-card, una card già atterrata o archiviata.

#### Scenario: ok dal pannello browser
- **GIVEN** una card in review
- **WHEN** arriva il commento «ok» con firma `agent:unknown`
- **THEN** la risposta è 403, la card resta in review e nessun agente riparte

### Requirement: KANBAN-154 — La firma della persona non si fabbrica da un processo locale

Una scrittura SHALL essere firmata come persona solo col segreto di un dispositivo associato (shell desktop, telefono, browser) o con l'identità di persona verificata dal ponte di un canale. Il segreto della shell SHALL stare nel portachiavi del sistema, solo per l'eseguibile della shell, mai in un file o nell'ambiente di un agente. Il segno dell'interfaccia da solo SHALL NOT bastare. Un ospite SHALL NOT firmare un ok.

#### Scenario: curl locale col segno dell'interfaccia
- **GIVEN** una richiesta dal loopback con `X-Topics-Action-Origin: interface` e nessun segreto di dispositivo
- **WHEN** scrive un commento o un messaggio in chat
- **THEN** la firma è `agent:unknown`

#### Scenario: la shell desktop
- **GIVEN** una richiesta della shell desktop con il suo segreto di dispositivo
- **WHEN** scrive «ok» su una card in review
- **THEN** la firma è della persona e l'ok conta

#### Scenario: risposta da un canale
- **GIVEN** una risposta da un canale il cui mittente è l'identità del proprietario riconosciuta dal server
- **WHEN** il ponte la scrive con la sua credenziale
- **THEN** la firma è del proprietario; con un mittente ignoto è `agent:unidentified`

#### Scenario: localhost con credenziale d'agente
- **GIVEN** una richiesta dal browser su localhost che porta anche una credenziale d'agente
- **WHEN** scrive «ok»
- **THEN** la firma è d'agente

#### Scenario: ospite
- **GIVEN** un ospite con un dispositivo associato
- **WHEN** scrive «ok» su una card in review
- **THEN** l'ok non conta

### Requirement: KANBAN-155 — Ogni giro della card continua nella sua chat

Quando una card con una chat riparte, il dispatcher SHALL lanciare il giro in quella chat dietro un confine di contesto visibile, senza cancellare messaggi. Il modello SHALL ripartire senza la storia di prima del confine: il motore nativo leggendo solo ciò che lo segue, gli altri provider con una sessione nuova. Il kickoff SHALL apparire come messaggio di sistema. Ogni tentativo parallelo SHALL essere una chat figlia della chat della card.

#### Scenario: secondo giro
- **GIVEN** una card con la chat C, rimessa in coda
- **WHEN** il dispatcher la rilancia
- **THEN** il giro gira in C, i messaggi del primo giro sono ancora in C, e il modello non li riceve

#### Scenario: Codex
- **GIVEN** la stessa card eseguita da Codex
- **WHEN** il dispatcher la rilancia
- **THEN** il giro parte su un thread Codex nuovo legato a C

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

#### Scenario: una chat con uno stato si sposta come le altre
- **GIVEN** una chat con stato todo, aperta a mano, e un'altra chat M
- **WHEN** la persona la sposta sotto M con «Sposta» (CHAT-MOVE-01), e poi la stacca
- **THEN** la sidebar la mostra sotto M col suo chip, poi di nuovo da sola, e `tasks.topic_id`, lo stato e i commenti della card non cambiano

### Requirement: KANBAN-157 — Aprire una card apre la sua chat

Dalla board, una card con una chat SHALL aprire quella chat con la banda dello stato in alto (stato, barra, CI, decisione di review e land). I commenti e le consegne della card SHALL leggersi nella chat come righe di sistema, nello stesso ordine del drawer di oggi.

#### Scenario: card in review
- **GIVEN** una card in review con la sua chat
- **WHEN** la persona la apre dalla board
- **THEN** vede la chat con la banda della review e i bottoni di decisione
