# idle-cpu Specification

## Purpose
L'app ferma non deve consumare CPU: un budget sul tempo di task del main thread a riposo.

## Requirements

### Requirement: IDLE-05 - A riposo il main thread non consuma CPU

Con una chat aperta e ferma il main thread del renderer SHALL restare sotto il
2% di un core su 10 secondi (4% nel banco a risorse limitate; misurato 0,2% sul runner CI), letto dal tempo
di task del browser e non dai fotogrammi chiesti.

#### Scenario: chat ferma per dieci secondi
- **GIVEN** una chat aperta, assestata, senza input né stream
- **WHEN** si legge `TaskDuration` all'inizio e alla fine della finestra
- **THEN** la differenza SHALL stare sotto il budget, altrimenti il passo CI esce 1
