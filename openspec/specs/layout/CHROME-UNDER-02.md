### Requirement: CHROME-UNDER-02 — Il titolo si legge anche con del testo dietro

Con le tab di lato il titolo a riposo non ha fondo. Quando qualcosa gli è scorso dietro,
UN velo SHALL coprire tutta la riga del titolo, da un lato all'altro: lascia intravedere
ciò che passa, sfocato, e si dissolve appena sotto la barra. Ha il colore della pagina che
sta sotto. Tornati in cima SHALL sparire. Il titolo e i comandi NON SHALL avere un fondo
loro sopra il testo: un riquadro taglia le parole dove finisce, e mezza parola si legge
come un errore. Contro la riga del proprio messaggio, nella chat, il velo SHALL finire con
la barra.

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
