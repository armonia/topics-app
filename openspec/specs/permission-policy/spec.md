## Purpose

Chi decide se uno strumento di un agente può partire: la catena che sceglie la
policy dei permessi di una chat. Il resto di «Approva per me» sta nella change
`approva-per-me` finché non viene archiviata.

## Requirements

### Requirement: PERMPOL-01 — La policy dei permessi segue una catena

La policy di una chat SHALL essere la prima valida fra: la sua (`topics.permission_policy`), quella del suo progetto, l'impostazione generale dell'app, e infine `review`. Un valore assente o sconosciuto SHALL contare come non scritto. Il livello di autonomia storico SHALL NOT cambiare per questo.

#### Scenario: chat senza scelta in un progetto che ha scelto
- **GIVEN** un progetto con policy `ask` e una chat senza policy sua
- **WHEN** si legge la policy della chat
- **THEN** vale `ask`

#### Scenario: la chat vince sul progetto
- **GIVEN** la stessa chat con policy `yolo`
- **WHEN** si legge la policy
- **THEN** vale `yolo`

#### Scenario: nessuno ha scelto
- **GIVEN** né chat, né progetto, né impostazione generale
- **WHEN** si legge la policy
- **THEN** vale `review`
