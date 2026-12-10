## ADDED Requirements

### Requirement: QG-CI-QUARANTINE-01 - Un rosso instabile o esterno va in quarantena invece di fermare le PR

Un file di test rosso che torna verde sul rerun dello stesso albero (instabile), o che il diff della PR non raggiunge, SHALL entrare in quarantena con una card sul board e non bloccare il verdetto; un file che il diff tocca direttamente SHALL continuare a bloccare. Un file in quarantena SHALL uscirne dopo 10 verdi su main, e oltre 10 voci o 14 giorni SHALL scattare un allarme.

#### Scenario: rosso e poi verde sullo stesso albero
- **WHEN** un file di test è rosso e il rerun dello stesso sha è verde
- **THEN** il file entra in quarantena con causa `flaky` e la run non è rossa per lui

#### Scenario: il diff tocca il file rosso
- **WHEN** il file rosso è fra quelli che la PR modifica
- **THEN** il rosso blocca, anche se il rerun è verde
