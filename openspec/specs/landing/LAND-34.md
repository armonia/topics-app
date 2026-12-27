### Requirement: LAND-34 — Un rosso dell'ambiente del ripasso non è un rosso della consegna

Il ripasso a orario SHALL eseguire i test di una consegna senza le variabili
`TOPICS_*`, `DATA_DIR` e `APP_DATA_DIR` del server, con una `HOME` usa e getta.
Al checkout SHALL prestare un binario `turn-host` esistente sulla macchina; se il
checkout lo richiede e la macchina non ne ha, un test rosso SHALL valere «non
misurato» e NON SHALL rimandare la card. Un file della suite unit NON SHALL essere
rilanciato se la CI della PR ha concluso con successo `pr-unit` e `verdict` sul
commit consegnato. Un rosso misurato SHALL continuare a rimandare la card.

#### Scenario: ambiente del server
- **GIVEN** un server con la sua cartella dati e i suoi tetti nelle variabili
- **WHEN** il ripasso esegue un test che sceglie solo `DATA_DIR`
- **THEN** il test vede la cartella che ha scelto e nessuna variabile del server

#### Scenario: nessun turn host
- **GIVEN** una macchina senza binario `turn-host`
- **WHEN** un test della consegna esce rosso
- **THEN** l'esito è «non misurato» e la card non viene rimandata

#### Scenario: già provato dalla CI
- **GIVEN** `pr-unit` e `verdict` verdi sul commit consegnato
- **WHEN** il ripasso guarda un file della suite unit
- **THEN** non lo rilancia

#### Scenario: rosso vero
- **GIVEN** un turn host presente e nessun verde della CI
- **WHEN** un test della consegna fallisce
- **THEN** la card torna all'agente col nome del test
