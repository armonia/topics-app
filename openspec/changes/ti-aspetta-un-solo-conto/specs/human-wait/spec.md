## ADDED Requirements

### Requirement: HOLD-32 — Una domanda di una persona non si perde

Una voce senza `ttl` SHALL restare aperta finché qualcuno la chiude. Nessuna regola automatica SHALL chiudere una card su cui una persona ha scritto dopo la consegna.

#### Scenario: sessanta giorni dopo
- **GIVEN** una voce senza `ttl` aperta sessanta giorni fa
- **WHEN** gira la pulizia
- **THEN** la voce è ancora aperta

### Requirement: HOLD-33 — Una nota di sistema per causa si sostituisce

Le note di sistema sulla stessa card per la stessa causa (sessioni esterne vive) SHALL stare in un solo spazio che si sostituisce, non accumularsi.

#### Scenario: due sessioni esterne in sequenza
- **GIVEN** una card con una nota «sessione esterna»
- **WHEN** la dispatcher ne scrive un'altra
- **THEN** la card ne ha una sola
