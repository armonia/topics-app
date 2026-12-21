### Requirement: CTX-FIRST-03 — L'indice di memoria arriva con un tetto

Il blocco `user:MEMORY.md` SHALL portare al massimo i primi 8.000 caratteri dell'indice,
tagliati a fine riga, seguiti da una nota con i caratteri rimasti fuori e il percorso del file
intero. Un indice più corto SHALL arrivare intero. La lista delle skill SHALL portare per ognuna
al massimo 100 caratteri di descrizione: il testo intero lo carica il tool `skill`.

#### Scenario: Un indice da 600 voci

- **GIVEN** un indice di memoria molto più lungo del tetto
- **WHEN** si compone il contesto di una chat nuova
- **THEN** il blocco porta la testa dell'indice e non la coda
- **AND** la nota nomina il percorso del file intero
