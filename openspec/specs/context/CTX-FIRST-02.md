### Requirement: CTX-FIRST-02 — La prima richiesta ha una riga nel bench

Il bench SHALL pubblicare i token della prima richiesta di una chat nuova del motore nativo,
misurati dallo script `scripts/bench/first-request.ts` con le stesse funzioni del provider,
accanto alle misure registrate di Claude Code, jcode e Codex. Senza chiave API il numero SHALL
essere dichiarato stimato, mai presentato come misurato.

#### Scenario: Il bench raccoglie l'artefatto

- **GIVEN** `bench/results/first-request.json` scritto dallo script
- **WHEN** gira `bun run bench`
- **THEN** la sezione «first request» mostra la riga nativa e le righe di confronto
- **AND** una stima porta l'etichetta `est`
