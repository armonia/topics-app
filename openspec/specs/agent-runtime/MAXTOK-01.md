### Requirement: MAXTOK-01 — Un giro tagliato dal tetto di output riprende, non finisce

Quando una risposta del modello termina con `stop_reason: max_tokens`, il loop
nativo SHALL riprendere invece di dichiarare il turno finito.

#### Scenario: tool_use tagliato a meta
- **GIVEN** una risposta tagliata mentre un `tool_use` era incompleto
- **THEN** il loop SHALL rifare la chiamata con un limite piu' alto, entro il massimo del modello, ed eseguire il tool

#### Scenario: testo troncato
- **GIVEN** una risposta di solo testo tagliata dal tetto
- **THEN** il loop SHALL continuare con un nuovo giro

#### Scenario: tetto ai rilanci
- **GIVEN** risposte tagliate di seguito oltre il numero massimo di rilanci
- **THEN** il turno SHALL terminare con `end: max_tokens`, senza ciclo infinito

#### Scenario: il tetto e' quello del modello
- **GIVEN** un modello che regge meno di 128k di output (Opus 4.5: 64k)
- **THEN** la richiesta, anche quella rilanciata, SHALL restare entro il suo massimo

#### Scenario: testo finale dopo una ripresa
- **GIVEN** una risposta tagliata, poi testo con uno strumento, poi il finale
- **THEN** il testo finale del turno SHALL contenere tutti e tre i pezzi
