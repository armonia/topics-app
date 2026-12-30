### Requirement: HOLD-30 — «Aspetta una persona» è UNA regola, calcolata dal server

Se una card o una chat aspetta una persona SHALL essere deciso da una funzione sola (`waitOnPerson`), sul testo intero e sul server, e SHALL viaggiare come campo. Nessun client SHALL rifare il calcolo sull'anteprima del testo.

#### Scenario: una domanda in fondo a un testo lungo
- **GIVEN** una card in review la cui domanda sta oltre i primi 240 caratteri
- **WHEN** si apre la board
- **THEN** la card è fra quelle che aspettano una persona

#### Scenario: una causa di macchina non aspetta una persona
- **GIVEN** una card ferma perché un nodo non è pronto
- **WHEN** si calcola chi aspetta una persona
- **THEN** la card non è fra quelle

#### Scenario: leggere la fine di una discussione lunga
- **GIVEN** una card in review con cinquanta commenti, la domanda nel penultimo
- **WHEN** il server cerca chi aspetta una persona
- **THEN** la trova, e nessuna lettura del database resta aperta dopo la risposta
