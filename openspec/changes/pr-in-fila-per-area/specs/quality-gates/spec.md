## ADDED Requirements

### Requirement: QG-PR-OVERLAP-01 - Le PR aperte che si sovrappongono si vedono subito
A ogni apertura o push di una PR, la CI SHALL elencare sulla PR le altre PR aperte che toccano gli stessi file, la stessa capability OpenSpec o lo stesso id di requisito, e SHALL fallire se due PR aperte aggiungono lo stesso id.

#### Scenario: Due PR sugli stessi file
- **WHEN** una seconda PR viene aperta su un file già toccato da una PR aperta
- **THEN** entro un minuto la seconda PR ha il commento di sovrapposizione e la label `sovrapposizione`

### Requirement: QG-REQ-IDS-01 - Gli id di requisito non collidono
`check:req-ids` SHALL fallire se un id è definito due volte nelle spec o se una change attiva aggiunge un id già esistente o aggiunto da un'altra change.

#### Scenario: Due change con lo stesso id
- **WHEN** due change attive aggiungono MOBILE-CHROME-14
- **THEN** `check:req-ids` esce 1 e nomina entrambe
