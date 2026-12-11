## ADDED Requirements

### Requirement: QG-CI-QUARANTINE-01 - Solo un'instabilità provata su main entra in quarantena, e ne esce o fa rosso

Un file di test SHALL entrare in quarantena solo da una run di main: rosso e poi verde a un retry dello stesso sha (instabile), o rosso, verde e di nuovo rosso su sha di main che non lo toccano (intermittente). Il rosso di una PR SHALL restare rosso e non aprire la quarantena. Sulle PR un file in quarantena SHALL girare fino a 3 volte e bloccare se è rosso 3 volte su 3; un file che il diff tocca SHALL bloccare sempre. Un file SHALL uscire dopo 5 verdi di fila su main, con un giro giornaliero sulla punta di main; oltre 10 voci o 14 giorni la CI di main SHALL essere rossa. Ogni voce SHALL avere un proprietario e una card.

#### Scenario: rosso e poi verde sullo stesso commit di main
- **WHEN** un file di test è rosso su main e il retry dello stesso sha è verde
- **THEN** il file entra in quarantena con causa `flaky` e la run non è rossa per lui

#### Scenario: il rosso di una PR
- **WHEN** un file di test è rosso su una PR, anche se verde al retry
- **THEN** la PR è rossa e lo stato della quarantena non cambia

#### Scenario: una PR rompe un test in quarantena
- **WHEN** un file in quarantena è rosso 3 volte su 3 su una PR
- **THEN** la PR è rossa

#### Scenario: oltre il tetto
- **WHEN** la quarantena ha più di 10 voci o una più vecchia di 14 giorni
- **THEN** `ci-quarantine.ts alarms` esce 1 e la CI di main è rossa
