### Requirement: CTX-FIRST-01 — I tool rari di Topics viaggiano differiti

Il motore nativo SHALL mandare con lo schema completo solo i tool di Topics essenziali
(delega, domande, processi, lettura della board); ogni altro tool di Topics SHALL viaggiare
con `defer_loading` e nominato in `tool_search`, come i tool MCP. Un tool differito già
chiamato nella storia e non più referenziato SHALL tornare caricato.

#### Scenario: Una chat nuova

- **GIVEN** la flotta ordinaria di tool (coding più 68 tool di Topics)
- **WHEN** si compone la prima richiesta
- **THEN** `spawn_agent` è caricato e `browser_observe` ha `defer_loading`
- **AND** `tool_search` elenca `browser_observe` fra i tool differiti
