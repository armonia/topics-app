### Requirement: E2E-ISO-03 — Il server di prova ascolta solo su questa macchina

Il server di prova ha le route di azzeramento armate. SHALL ascoltare solo su
`127.0.0.1`, qualunque `SERVER_HOST` erediti; solo chi lo chiede per nome
(`TOPICS_TEST_SERVER_HOST`) apre le altre interfacce.

#### Scenario: avvio senza chiedere niente
- **GIVEN** un ambiente con `SERVER_HOST=0.0.0.0` ereditato
- **THEN** la porta del server di prova SHALL essere aperta solo su `127.0.0.1`
