### Requirement: CTX-STABLE-01 — Il prompt di sistema non cambia fra due turni

Il prompt di sistema del motore nativo SHALL essere identico byte per byte fra due turni della
stessa sessione. Un valore che varia col tempo (come l'età del grafo del codice) SHALL NOT
entrare nel testo finché non cambia ciò che l'agente deve fare: l'età compare solo in giorni
interi e solo da grafo vecchio.

#### Scenario: Due turni dello stesso topic

- **GIVEN** un progetto con un grafo del codice
- **WHEN** il contesto si compone due volte a distanza di minuti
- **THEN** il blocco project-awareness è identico
- **AND** il prompt di sistema nativo è identico
