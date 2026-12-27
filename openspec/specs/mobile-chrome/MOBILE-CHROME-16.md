### Requirement: MOBILE-CHROME-16 — Il numero sulla porta Profilo conta solo ciò che aspetta te

Sotto i 768px il numero sulla porta Profilo SHALL contare solo le cose da
decidere, con l'ambra. Se sono zero e la campanella non è vuota la porta SHALL
portare al massimo un punto neutro. Il totale SHALL stare nella campanella, e il
nome accessibile della porta SHALL dire entrambi.

#### Scenario: qualcosa aspetta una risposta
- **GIVEN** la home sul telefono con una card in review
- **THEN** la porta Profilo porta il numero delle cose da decidere, senza coprire il pallino del carico

#### Scenario: niente da decidere, campanella non vuota
- **GIVEN** la campanella con notifiche e nessuna da decidere
- **THEN** la porta Profilo porta un punto neutro e nessun numero
