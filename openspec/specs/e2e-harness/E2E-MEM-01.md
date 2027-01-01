### Requirement: E2E-MEM-01 — Il banco non tiene in memoria ciò che nessuna prova usa

Il banco e2e SHALL dare al Chromium che il server di prova pilota la shell
headless della stessa build di Playwright, dove quella shell è sul disco (Linux),
e SHALL tenere il browser ricevuto dove non c'è. I worker di Playwright SHALL
partire con un tetto allo heap di V8 (`--max-old-space-size` e
`--max-semi-space-size` in `NODE_OPTIONS`), senza sostituire una misura di heap
scelta da chi lancia la corsa.

Nessuna prova si toglie e nessuna soglia si alza per stare dentro il tetto: un
worker che lo esaurisce è un rosso da capire.

#### Scenario: il server di prova parte con la shell headless
- **GIVEN** una cartella di Playwright con Chromium e la sua shell headless
- **WHEN** il banco compone l'ambiente del server di prova
- **THEN** `CHROMIUM_PATH` SHALL indicare la shell della stessa build
- **AND** senza la shell accanto SHALL restare il browser ricevuto

#### Scenario: chi ha già scelto lo heap non viene scavalcato
- **GIVEN** `NODE_OPTIONS` con un `--max-old-space-size`
- **WHEN** la configurazione di Playwright si carica
- **THEN** il valore SHALL restare quello
