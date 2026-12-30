### Requirement: CHROME-UNDER-02 — Il titolo si legge anche con del testo dietro

Con le tab di lato, e sul telefono, il titolo a riposo non ha fondo. Quando qualcosa gli è scorso dietro,
UN velo SHALL coprire tutta la riga del titolo, da un lato all'altro: lascia intravedere
ciò che passa, e SHALL finire netto col piede della barra, senza sfumare (30/12). Ciò che passa SHALL tenere il suo bordo:
il velo è al 94% del colore della pagina con una sfocatura di 2px, perché una larga allarga un blocco scuro in un alone
grigio, che è una sfumatura per un'altra strada. Sotto i 768px il velo SHALL essere pieno e senza sfocatura: lì la testata è
larga quanto il testo, e anche una traccia di un blocco scuro si legge come un riquadro dietro il titolo. Lo stesso vetro SHALL valere per ogni barra che ha righe dietro: titolo,
tasti in basso, testa e piede della colonna, teste delle colonne in bacheca, piede della chat. Ha il
colore della pagina che sta sotto. Tornati in cima SHALL sparire. Il titolo e i comandi NON SHALL avere un fondo
loro sopra il testo: un riquadro taglia le parole dove finisce, e mezza parola si legge
come un errore.

Il velo lo dipinge la cella, non la barra, che resta senza fondo e senza sfocatura
(`CHROME-01`). La striscia di tab ha le sue card e NON SHALL avere il velo; fra una
tab e l'altra, mentre qualcosa passa, SHALL esserci il fondo della pagina, perché in sei
pixel si leggerebbe solo mezza cifra. Oltre l'ultima tab la barra resta trasparente. Il nome SHALL
restare almeno a 4,5:1 nel punto peggiore dello scorrimento, in chiaro e in scuro.

#### Scenario: una pagina che scorre dietro il titolo
- **GIVEN** una chat o una pagina dell'app, in chiaro e in scuro
- **WHEN** scorre dietro il titolo
- **THEN** la riga ha il velo, il titolo non ha un riquadro, e il contrasto peggiore resta sopra 4,5:1
- **WHEN** torna in cima
- **THEN** il velo non c'è più

#### Scenario: la striscia di tab
- **GIVEN** più tab in alto, in chiaro e in scuro
- **WHEN** la pagina scorre dietro la barra
- **THEN** fra una tab e l'altra non si legge niente
- **WHEN** torna in cima
- **THEN** fra le tab non c'è nessun fondo aggiunto
