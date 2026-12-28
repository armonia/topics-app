### Requirement: MSEL-15: «Automatico» nel motore di Topics sceglie, e sale una volta sola

Quando né il messaggio né la chat nominano un modello e il turno passa dal motore
di Topics, il turno SHALL partire sul modello di uso normale più recente (la
famiglia Sonnet). Il turno successivo SHALL partire sul più capace più recente
(la famiglia Opus) quando il turno prima ha lanciato un sotto-agente, oppure ha
fatto almeno 15 chiamate a strumenti, oppure l'ultima chiamata al modello
superava 60.000 token di contesto. Le tre soglie SHALL stare in
`agent-engine.json`, sotto `autoModel` (`subAgents`, `toolCalls`,
`contextTokens`), con questi valori di partenza. Nessun id di modello SHALL
essere scritto a mano: vale il più recente della famiglia che il motore serve.

La salita SHALL avvenire solo all'inizio di un turno, mai a metà, una volta
sola, e la chat SHALL NOT tornare giù: ogni cambio di modello butta la cache.
Un modello scelto a mano (sul messaggio, sulla chat, o come predefinito nelle
Impostazioni o in `CLAUDE_MODEL`) SHALL NOT essere toccato. Dopo la salita il
chip del composer SHALL dire «Automatico · <modello>». I due server SHALL
decidere allo stesso modo.

#### Scenario: una chat che diventa lavoro
- **GIVEN** una chat in Automatico il cui primo turno ha fatto 15 chiamate a strumenti
- **WHEN** parte il turno successivo
- **THEN** parte sul più capace più recente, e il chip lo nomina
- **AND** tutti i giri del primo turno sono rimasti sul modello di uso normale

#### Scenario: dopo la salita non si torna giù
- **GIVEN** una chat salita
- **WHEN** un turno piccolo è seguito da un altro
- **THEN** il modello resta il più capace

#### Scenario: scelta a mano
- **GIVEN** una chat con un modello scelto nel selettore
- **WHEN** il turno prima supera ogni soglia
- **THEN** il turno parte sul modello scelto

#### Scenario: sotto le soglie
- **GIVEN** un turno con 14 chiamate, nessun sotto-agente e 60.000 token
- **WHEN** parte il turno successivo
- **THEN** parte sul modello di uso normale
