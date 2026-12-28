### Requirement: MOBILE-CHROME-16 — La porta Profilo non porta numeri: quanto aspetta si legge nella campanella

Sotto i 768px la faccia della porta Profilo NON SHALL portare né un numero né un
punto, e il suo nome accessibile NON SHALL contenere un conto. Il conto delle
notifiche SHALL stare sulla campanella, in testa alla pane Profilo.

#### Scenario: qualcosa aspetta una risposta
- **GIVEN** la home sul telefono con una card in review
- **WHEN** si apre il Profilo
- **THEN** la campanella porta il numero delle notifiche
- **AND** la porta Profilo non porta né numero né punto
