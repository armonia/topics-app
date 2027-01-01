### Requirement: MOBILE-CHROME-16 — La porta Profilo è una faccia, senza numeri

Sotto i 768px la porta Profilo SHALL portare la faccia (o le iniziali) e nient'altro: né numero, né punto, e il suo
nome accessibile dice dove porta. Un conto accanto a una faccia si legge come qualcosa che riguarda la persona, e non lo
era (Attilio, 23/12: «le notifiche sulla faccia che non si capisce perché sono lì»). Quante cose aspettano la persona
SHALL dirlo la porta accanto (MOBILE-CHROME-11) e la campanella, che sta in testa al Profilo e nella pagina Agenti.

#### Scenario: qualcosa aspetta una risposta
- **GIVEN** la home sul telefono con una card in review e nessuna chat ferma
- **THEN** il numero sta su «Da guardare», è quello della campanella, e la porta Profilo non ne porta

#### Scenario: niente da decidere, qualcosa da guardare
- **GIVEN** la campanella con righe solo sotto «Altro»
- **THEN** la porta Profilo resta una faccia
