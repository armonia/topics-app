## MODIFIED Requirements

### Requirement: BOARD-UNSTICK-01 — Una card ferma da un'ora senza un motivo leggibile ne riceve uno

Una card in coda ferma senza motivo leggibile SHALL ricevere dal sistema UNA nota
di servizio col motivo calcolato e l'ora di ripresa (KANBAN-RECON-08), entro 30
minuti, intervallo del giro compreso: la soglia non è più di un'ora. Il titolo
resta quello di prima perché il requisito si riconosce da lì. Se la macchina
assegnata non risponde, la card SHALL tornare in coda su un'altra.

#### Scenario: la nota è una sola
- **WHEN** lo sweep gira due volte sulla stessa card ferma
- **THEN** esiste una sola nota

#### Scenario: ferma da mezz'ora
- **GIVEN** una card in coda ferma senza motivo leggibile
- **WHEN** sono passati 30 minuti
- **THEN** ha la nota col motivo e l'ora di ripresa
