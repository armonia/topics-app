### Requirement: MOBILE-CHROME-16 — Il numero sulla porta Profilo conta solo ciò che aspetta te

Sotto i 768px la porta Profilo SHALL portare, in ambra e tondo, il numero delle cose che aspettano la persona: lo stesso
che dice la campanella («Prima queste» più «Poi»), letto dalla stessa fonte. Con zero cose da decidere e qualcosa sotto
«Altro» SHALL portare solo un punto neutro; con la campanella vuota, niente. Il suo nome accessibile SHALL dire entrambi
i conti. Il numero NON SHALL restare a zero quando qualcosa aspetta davvero, e SHALL essere disegnato una volta sola:
quando lo porta la porta accanto («Da guardare», MOBILE-CHROME-11), sul Profilo resta la faccia.

#### Scenario: qualcosa aspetta una risposta
- **GIVEN** la home sul telefono con una card in review e una chat ferma
- **THEN** la porta Profilo porta il numero che dice la campanella

#### Scenario: nessuna chat ferma
- **GIVEN** la home sul telefono con una card in review e nessuna chat ferma
- **THEN** il numero sta su «Da guardare» e la porta Profilo non ne porta

#### Scenario: niente da decidere, qualcosa da guardare
- **GIVEN** la campanella con righe solo sotto «Altro»
- **THEN** la porta Profilo porta un punto neutro e nessun numero

#### Scenario: campanella vuota
- **GIVEN** niente da decidere e niente da guardare
- **THEN** la porta Profilo non porta né numero né punto
