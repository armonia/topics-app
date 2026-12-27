### Requirement: CHROME-UNDER-02 — Il titolo si legge anche con del testo dietro

Con le tab di lato il titolo a riposo non ha fondo. Quando qualcosa gli è scorso dietro,
il titolo e i comandi della sua riga SHALL prendere il fondo e la sfocatura delle card
della striscia (`CHROME-01`); tornati in cima SHALL perderli. La barra NON SHALL
prendere né fondo né sfocatura. Il nome SHALL restare almeno a 4,5:1 nel punto peggiore
dello scorrimento, in chiaro e in scuro.

#### Scenario: una pagina che scorre dietro il titolo
- **GIVEN** una chat o la pagina dei consumi, in chiaro e in scuro
- **WHEN** scorre dietro il titolo
- **THEN** il titolo ha il suo fondo, e il contrasto peggiore resta sopra 4,5:1
- **WHEN** torna in cima
- **THEN** il titolo non ha più fondo
