### Requirement: ASK-16 -- Una domanda si risponde dalla tastiera con una regola sola

In ogni domanda (del turno, aperta, sulla board, nel mazzo) le frecce SHALL
spostare l'evidenziazione senza scegliere, Invio SHALL scegliere l'opzione
evidenziata e i tasti da 1 a 9 SHALL scegliere direttamente. All'inizio SHALL
essere evidenziata l'opzione consigliata; se non c'è, nessuna, e Invio NON SHALL
rispondere. Nella scelta multipla Spazio SHALL segnare e Cmd+Invio SHALL inviare.
Nel mazzo una risposta SHALL portare alla domanda dopo e l'invio finale SHALL
restare uno solo. Valgono le protezioni di DIALOG-02 contro il tasto tenuto
premuto, la composizione e i primi 400 ms, tranne per Invio in un campo dove la
persona ha già scritto; lì i 400 ms valgono solo per l'Invio semplice di un
consenso.

Il campo della chat SHALL vincere finché contiene testo o allegati. Da vuoto,
con una domanda aperta, Freccia giù SHALL entrare nella domanda e Invio SHALL
valere sull'opzione evidenziata; Freccia su SHALL restare la cronologia e i
numeri SHALL restare caratteri. Un secondo Invio entro 400 ms da quando il campo
aveva del testo NON SHALL rispondere a una domanda.

Le domande di classe soldi, pubblico, persone o irreversibile, l'approvazione di
un piano, il rilascio di una card, l'accensione di un lavoro programmato e i
permessi degli strumenti SHALL chiedere Cmd+Invio, qualunque sia la classe della
domanda; così anche la conferma di un invio, in chat e sulla card.
L'evidenziazione lì NON SHALL valere come scelta, e Spazio sull'opzione
evidenziata NON SHALL rispondere: il consenso resta un gesto (PERM-03). Un Invio
semplice sull'opzione evidenziata, che non risponde, SHALL dire con una riga breve
quale tasto conferma, senza spostare niente.

Il divieto vale per le opzioni pronte: difende da un sì dato di riflesso. Una
risposta scritta a mano nel campo libero SHALL partire con lo stesso tasto in ogni
classe di domanda: Invio nel campo di una riga; nel campo di più righe Invio SHALL
andare a capo e Cmd+Invio SHALL inviare. Un campo vuoto NON SHALL inviare.
Il campo di una riga SHALL avere al suo interno, appena c'è del testo, un pulsante
Invia con un nome accessibile e un'area di tocco di almeno 44 px sul telefono, che
NON SHALL cambiare l'altezza del campo.

SHALL rispondere una superficie sola, quella in cima: con un dialogo aperto, o
col fuoco in un terminale, un editor o un browser, nessuna domanda SHALL prendere
tasti. Ogni opzione SHALL mostrare il suo numero, e nessun pulsante SHALL
cambiare larghezza quando il segno del tasto si sposta.

#### Scenario: la consigliata dal campo della chat
- **GIVEN** il campo della chat vuoto e una domanda con un'opzione consigliata
- **WHEN** premo Freccia giù e poi Invio
- **THEN** parte la risposta consigliata

#### Scenario: il campo della chat con del testo
- **GIVEN** la stessa domanda e del testo nel campo
- **WHEN** premo Invio
- **THEN** parte il messaggio e la domanda resta aperta

#### Scenario: nessuna consigliata
- **GIVEN** una domanda senza opzione consigliata
- **WHEN** premo Invio nel campo della chat vuoto
- **THEN** non parte nessuna risposta

#### Scenario: una scelta multipla
- **WHEN** segno due opzioni con Spazio e premo Invio
- **THEN** non parte niente
- **WHEN** premo Cmd+Invio
- **THEN** partono le due opzioni

#### Scenario: un consenso
- **GIVEN** una domanda sui soldi, un piano o il permesso di uno strumento
- **WHEN** premo Invio
- **THEN** non viene dato nessun consenso
- **WHEN** premo Freccia giù e poi scrivo una frase con uno spazio
- **THEN** non viene dato nessun consenso
- **WHEN** premo Cmd+Invio sull'opzione evidenziata
- **THEN** la risposta parte

#### Scenario: una risposta scritta a mano sotto un consenso
- **GIVEN** una domanda di classe irreversibile
- **WHEN** premo Invio nel campo libero vuoto
- **THEN** non parte niente
- **WHEN** scrivo una frase nel campo e premo Invio, o il pulsante Invia
- **THEN** la frase arriva all'agente e la domanda si chiude

#### Scenario: Invio sull'opzione di un consenso
- **GIVEN** una domanda di classe irreversibile con un'opzione evidenziata
- **WHEN** premo Invio
- **THEN** non parte niente e compare «⌘Invio per confermare» (Ctrl fuori dal Mac)
- **AND** nessun elemento della domanda si sposta

#### Scenario: una scelta che unisce una card
- **GIVEN** una domanda di classe visiva con un'opzione che approva una card
- **WHEN** premo Invio due volte dal campo della chat vuoto
- **THEN** la card non viene approvata
