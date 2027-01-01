### Requirement: SETPAGE-12 — I collegamenti sono un elenco con il dettaglio di quello scelto

La sezione Collegamenti SHALL elencare i server MCP, il calendario e la posta, e mostrare di
fianco il dettaglio di quello scelto; dove non c'è posto SHALL mostrare l'elenco e poi il
dettaglio con la via per tornare. Un server MCP SHALL dire stato, quanti strumenti e quanto
serve, e si SHALL poter spegnere, riaccendere, autorizzare, aggiungere indicando il suo file e
togliere insieme al file aggiunto. I consensi «sempre» SHALL potersi togliere. Calendario e posta
SHALL usare la stessa logica dei pannelli aperti dal composer e dalla tessera (SETHOME-01).

#### Scenario: Spegnere un server
- **GIVEN** un server MCP attivo
- **WHEN** premo il suo interruttore
- **THEN** il server risulta spento, nel dettaglio e nell'elenco

#### Scenario: Un indirizzo apre il suo dettaglio
- **WHEN** apro l'indirizzo del calendario
- **THEN** il dettaglio del calendario è in vista, anche sul telefono
