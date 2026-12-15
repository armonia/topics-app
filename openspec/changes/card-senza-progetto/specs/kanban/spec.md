## ADDED Requirements

### Requirement: KANBAN-143 — Una chat senza progetto lavora le card senza progetto

Una chat che esiste ma non ha una cartella di progetto SHALL creare le sue card sulla board
delle card senza progetto (`_none`) e SHALL leggere quella board con `list_tasks`, invece di
essere rifiutata. Se alla chat è legata una card, la sua board SHALL restare quella della card.
Una chiave di sessione che non corrisponde a nessuna chat SHALL restare rifiutata con `no_project`.

#### Scenario: crea una card
- **GIVEN** una chat senza cartella di progetto
- **WHEN** chiama `create_task` con un titolo
- **THEN** la card nasce in backlog con progetto `_none`

#### Scenario: legge le sue card
- **GIVEN** una card senza progetto e una card del progetto «one»
- **WHEN** la chat senza progetto chiama `list_tasks`
- **THEN** riceve solo la card senza progetto

#### Scenario: sessione sconosciuta
- **GIVEN** una chiave di sessione che non esiste
- **WHEN** chiama `create_task`
- **THEN** la risposta è 400 con codice `no_project`

### Requirement: KANBAN-144 — «Sposta su…» porta una card fuori da ogni progetto

Il menu «Sposta su…» del drawer di una card SHALL offrire per prima la voce «Senza progetto»,
che sposta la card sulla board `_none`, seguita dai progetti veri. Mentre l'indice dei progetti
carica il menu SHALL mostrare l'attesa, non una lista con la sola voce «Senza progetto».

#### Scenario: card di un progetto
- **GIVEN** una card del progetto «one»
- **WHEN** la persona apre «Sposta su…»
- **THEN** la prima voce è «Senza progetto», poi «one»

#### Scenario: indice in caricamento
- **GIVEN** l'indice dei progetti non ancora arrivato
- **WHEN** la persona apre «Sposta su…»
- **THEN** il menu mostra l'attesa
