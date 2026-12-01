## ADDED Requirements

### Requirement: KANBAN-133 — La barra di una card arriva a chi la lavora

Quando una card ha una barra (`tasks.bar`), il kickoff dell'agente SHALL mostrarla per intero,
incorniciata come dato della card, e gli strumenti `get_task` e `get_global_task` SHALL stamparla.
Quando la card la lavora un nodo, la barra SHALL viaggiare nella descrizione che il nodo riceve.
Quando la barra manca, kickoff, strumenti e descrizione SHALL restare come prima, senza righe vuote.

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

### Requirement: KANBAN-134 — La barra della card si vede e si scrive dal drawer

Il drawer di una card SHALL mostrare il testo della barra accanto ai dettagli che già mostra, e
SHALL permettere a una persona di scriverla o correggerla. Quando manca, il campo SHALL dirlo.

#### Scenario: card con barra
- **GIVEN** una card con la barra `bun test x.test.ts esce 0`
- **WHEN** la persona apre il drawer
- **THEN** legge la barra per intero

#### Scenario: card senza barra
- **GIVEN** una card senza barra
- **WHEN** la persona apre il drawer e scrive una barra
- **THEN** la barra è salvata e si legge riaprendo il drawer

#### Scenario: campo aperto e non toccato
- **GIVEN** una persona che ha aperto il campo della barra senza scriverci
- **WHEN** un agente scrive la barra e poi la persona esce dal campo
- **THEN** la barra dell'agente resta
