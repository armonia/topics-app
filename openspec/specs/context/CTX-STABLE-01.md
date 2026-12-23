### Requirement: CTX-STABLE-01 — Il testo di sistema e il contesto non cambiano fra due turni

Il prompt di sistema del motore nativo e il blocco project-awareness SHALL essere identici byte per
byte fra due turni della stessa sessione: un blocco che cambia viene rimandato e rompe la cache. Un valore che varia col tempo (come l'età del grafo del codice) SHALL NOT
entrare nel testo finché non cambia ciò che l'agente deve fare: l'età compare solo in giorni
interi e solo da grafo vecchio.

#### Scenario: Due turni dello stesso topic

- **GIVEN** un progetto con un grafo del codice
- **WHEN** il contesto si compone due volte a tre ore di distanza
- **THEN** lo slot project-awareness ha lo stesso hash e non viene rimandato
- **AND** il prompt di sistema nativo è identico
