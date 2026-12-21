### Requirement: CTX-FIRST-03 — L'indice di memoria arriva col limite di Claude Code

Il blocco `user:MEMORY.md` SHALL portare le prime 200 righe o i primi 25 KB dell'indice, quello
che arriva prima, tagliati a fine riga, seguiti da una nota con le righe rimaste fuori e il
percorso del file intero. È il limite che Claude Code applica allo stesso file. Un indice più
corto SHALL arrivare intero e identico.

#### Scenario: Un indice da 450 righe

- **GIVEN** un indice di memoria di 450 righe
- **WHEN** si compone il contesto di una chat nuova
- **THEN** il blocco porta le prime 200 righe e non le altre
- **AND** la nota nomina il percorso del file intero

#### Scenario: Righe larghe

- **GIVEN** un indice sotto le 200 righe ma sopra i 25 KB
- **WHEN** si compone il contesto
- **THEN** il taglio cade a fine riga entro i 25 KB
