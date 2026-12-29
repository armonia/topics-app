### Requirement: SETPAGE-03 — Nessuna delle 86 voci dei vecchi menu si perde

Un test SHALL tenere l'elenco delle 86 voci approvate col disegno e fallire se
una non ha una porta che esiste: una voce della pagina o l'elemento della
superficie che ancora la ospita.

#### Scenario: Una voce senza porta
- **GIVEN** l’elenco delle 86 voci
- **WHEN** una superficie sparisce senza dare un posto nuovo alle sue voci
- **THEN** il test fallisce e le nomina
