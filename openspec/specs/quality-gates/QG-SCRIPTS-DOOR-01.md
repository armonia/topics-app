### Requirement: QG-SCRIPTS-DOOR-01 - I controlli passano da un comando solo

`bun run check <nome>` SHALL lanciare il controllo di quel nome e restituire il suo codice d'uscita. Un nome che qualcuno chiama da un workflow, da un cancello o da un server SHALL restare in package.json come `check:<nome>`, e l'ingresso unico lo inoltra lì. Un controllo lanciato solo a mano SHALL NOT avere una voce in package.json. Senza nome, o con un nome che non esiste, SHALL uscire 2 con l'elenco.

#### Scenario: un controllo per nome
- **GIVEN** il checkout
- **WHEN** gira `bun run check nul`
- **THEN** gira `check:nul` ed esce col suo codice

#### Scenario: nome che non esiste
- **GIVEN** il checkout
- **WHEN** gira `bun run check no-such-check`
- **THEN** esce 2 ed elenca i nomi

> Tests: `scripts/check/door.test.ts`.
