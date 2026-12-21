## ADDED Requirements

### Requirement: SESSDEF-01 - Una chat nuova nasce dal profilo predefinito

Una chat creata senza motore, modello, effort o Fast SHALL riceverli dal profilo predefinito risolto, campo per campo: prima l'override del progetto, poi il default globale, poi il default del motore. Ciò che la richiesta nomina SHALL vincere. Modello, effort e Fast del profilo SHALL NOT applicarsi quando la richiesta nomina un motore diverso da quello del profilo.

#### Scenario: chat nuova in un progetto con override
- **GIVEN** un default globale `claude-code` / `opus` / effort `high` e un progetto che sceglie il modello `sonnet`
- **WHEN** la persona crea una chat in quel progetto senza scegliere niente
- **THEN** la chat nasce con `claude-code`, `sonnet` ed effort `high`

#### Scenario: la richiesta nomina un altro motore
- **GIVEN** un profilo con motore `claude-code` e modello `opus`
- **WHEN** la chat nasce chiedendo `codex`
- **THEN** la chat usa `codex` col suo modello di default, non `opus`

### Requirement: SESSDEF-02 - Il profilo si imposta globale e per progetto

Le impostazioni SHALL tenere un profilo globale (motore, modello, effort, Fast, delega) e ogni progetto SHALL poterne sovrascrivere ogni voce; una voce del progetto a null SHALL seguire il globale. Il modello della delega globale SHALL essere l'impostazione `taskSubagentModel` già esistente. Un valore fuori dagli insiemi ammessi SHALL essere rifiutato con 400.

#### Scenario: override tolto
- **GIVEN** un progetto con modello `sonnet` sovrascritto
- **WHEN** la persona rimette la voce a «segue il globale»
- **THEN** il progetto torna al modello globale e le altre voci restano com'erano

### Requirement: SESSDEF-03 - La delega segue il profilo del progetto

Un sotto-agente lanciato dentro una card SHALL usare il modello di delega del progetto in cui lavora, altrimenti quello globale; un `model` esplicito sulla spawn SHALL vincere sempre.

#### Scenario: progetto con delega propria
- **GIVEN** delega globale `sonnet` e un progetto con delega `opus`
- **WHEN** l'agente di una card di quel progetto lancia un sotto-agente senza modello
- **THEN** il sotto-agente gira su `opus`
