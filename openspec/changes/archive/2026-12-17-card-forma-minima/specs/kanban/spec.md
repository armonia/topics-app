## ADDED Requirements

### Requirement: KANBAN-134 — La barra di una card arriva a chi la lavora

Quando una card ha una barra (`tasks.bar`), il kickoff dell'agente SHALL mostrarla per intero,
incorniciata come dato della card, e gli strumenti `get_task` e `get_global_task` SHALL stamparla.
Quando la card la lavora un nodo, la barra SHALL viaggiare nella descrizione che il nodo riceve.
Quando la barra manca, quei testi SHALL restare come prima, senza righe vuote.

#### Scenario: card con barra
- **GIVEN** una card con la barra `bun test x.test.ts esce 0`
- **WHEN** il dispatcher prepara il kickoff
- **THEN** il testo contiene quella barra dentro la cornice dei dati della card

#### Scenario: la barra in get_task
- **GIVEN** la stessa card
- **WHEN** l'agente chiama `get_task`
- **THEN** la risposta contiene la barra

#### Scenario: card lavorata da un nodo
- **GIVEN** la stessa card assegnata a un nodo
- **WHEN** il dispatcher manda la corsa al nodo
- **THEN** la descrizione che il nodo riceve contiene la barra, dopo quella della card e prima del thread

#### Scenario: card senza barra
- **GIVEN** una card senza barra
- **WHEN** si prepara il kickoff, si chiama `get_task` o si manda la corsa a un nodo
- **THEN** il testo è identico a quello di prima della regola

### Requirement: KANBAN-135 — La barra della card si vede e si scrive dal drawer

I dettagli di una card SHALL mostrare il testo della barra per intero e per primo, e SHALL permettere a una persona di scriverla o correggerla. Una card ancora aperta senza barra SHALL
offrire di scriverla; una chiusa no. Quando una consegna aspetta una decisione, la barra SHALL
leggersi accanto ai bottoni, senza aprire niente.

#### Scenario: card con barra
- **GIVEN** una card con la barra `bun test x.test.ts esce 0` e una descrizione lunga
- **WHEN** la persona apre i dettagli
- **THEN** legge la barra per intero senza scorrere

#### Scenario: card senza barra
- **GIVEN** una card aperta senza barra
- **WHEN** la persona apre i dettagli e scrive una barra
- **THEN** la barra è salvata e si legge riaprendo la card

#### Scenario: card chiusa senza barra
- **GIVEN** una card fatta senza barra
- **WHEN** la persona apre i dettagli
- **THEN** nessuna riga le chiede di scriverla

#### Scenario: consegna da decidere
- **GIVEN** una card con barra in review
- **WHEN** la persona apre la card
- **THEN** la barra si legge accanto ai bottoni di decisione

#### Scenario: campo aperto e non toccato
- **GIVEN** una persona che ha aperto il campo della barra, o della descrizione, senza scriverci
- **WHEN** un agente scrive quel campo e poi la persona ne esce
- **THEN** il testo dell'agente resta

### Requirement: KANBAN-136 — L'agente prova la barra prima di consegnare

Con la barra l'agente SHALL ricevere la regola di consegna: provarla prima di consegnare, riportarne
l'esito, dichiarare non misurato ciò che lì non si può misurare, non consegnare come finita una prova
rossa. Nel kickoff, nel fan-out e nella
ripresa la regola SHALL stare fuori dalla cornice dei dati e non citare il testo della barra. Una card
senza barra non la riceve.

#### Scenario: card con barra
- **GIVEN** una card con una barra
- **WHEN** il dispatcher prepara il kickoff
- **THEN** fuori dalla cornice il testo dice di provarla prima di consegnare

#### Scenario: la card si riprende
- **GIVEN** la stessa card, già lavorata
- **WHEN** una persona scrive e il dispatcher prepara la ripresa
- **THEN** il testo ripete la regola

#### Scenario: card lavorata da un nodo
- **GIVEN** la stessa card assegnata a un nodo
- **WHEN** il dispatcher manda la corsa al nodo
- **THEN** la regola viaggia accanto alla barra

#### Scenario: card senza barra
- **GIVEN** una card senza barra
- **WHEN** si prepara il kickoff, la ripresa o la corsa di un nodo
- **THEN** il testo non parla di barre
