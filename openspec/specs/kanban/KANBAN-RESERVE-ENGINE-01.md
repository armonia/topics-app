### Requirement: KANBAN-RESERVE-ENGINE-01 — Una card passa da sola a jcode solo se una persona lo ha scelto come riserva

Quando il motore di una card è esaurito, il distributore SHALL passarla al motore
successivo nell'ordine scelto dalla persona («Motori di riserva»). jcode si paga a
consumo: SHALL entrare in quell'ordine solo se la persona ce l'ha messo, per la
board o per tutte, e SHALL NOT partire da solo quando l'ordine non è impostato, quando
ha risposto che il credito è finito, o quando è configurato un modello gratuito.

#### Scenario: nessun ordine impostato
- **GIVEN** Claude e Codex esauriti e nessun motore di riserva scelto
- **THEN** la card aspetta, e jcode non parte

#### Scenario: jcode scelto come riserva
- **GIVEN** la stessa card, con jcode nell'ordine scelto dalla persona
- **THEN** la card passa a jcode e lo scrive

> Tests: `native/server-app/src/wire/dispatcher/host_ports/tests/auto_model.rs`.
