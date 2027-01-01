### Requirement: CHROME-UNDER-02 — Il titolo si legge anche con del testo dietro

A riposo la barra non ha fondo: né il titolo (tab di lato, telefono) né la striscia di tab. Quando qualcosa le è scorso dietro,
UN fondo SHALL coprire tutta la riga, da un lato all'altro: è PIENO, senza sfocatura, a ogni larghezza (31/12), e
SHALL finire netto col piede della barra, senza sfumare. Ciò che passa continua a scorrere sotto la testata, ma attraverso
non se ne SHALL leggere niente: anche al 94% un blocco scuro lasciava righe pallide accanto al titolo. Lo stesso fondo SHALL
valere per ogni barra che ha righe dietro: titolo, tasti in basso, testa e piede della colonna, teste delle colonne in
bacheca, piede della chat, spazio fra due tab. Ha il colore della pagina che sta sotto, e fra testata e pagina NON SHALL
vedersi una riga di stacco. Nella finestra traslucida del Mac, dove un fondo pieno sarebbe una fascia, NON SHALL esserci
fondo: la pagina finisce al piede della testata e ciò che passa dietro il titolo non si disegna. Tornati in cima SHALL sparire. Il titolo e i comandi NON SHALL avere un fondo
loro sopra il testo: un riquadro taglia le parole dove finisce, e mezza parola si legge
come un errore.

Il fondo lo dipinge la cella, non la barra, che resta senza fondo e senza sfocatura
(`CHROME-01`). La striscia di tab SHALL avere lo stesso fondo (1/1): con quello delle sole card il testo
passava accanto ai nomi e oltre l'ultima. Il nome SHALL
restare almeno a 4,5:1 nel punto peggiore dello scorrimento, in chiaro e in scuro.

#### Scenario: una pagina che scorre dietro il titolo
- **GIVEN** una chat o una pagina dell'app, in chiaro e in scuro
- **WHEN** scorre dietro il titolo
- **THEN** la riga ha il fondo, niente di ciò che passa si legge attraverso, il titolo non ha un riquadro, e il contrasto peggiore resta sopra 4,5:1
- **WHEN** torna in cima
- **THEN** il fondo non c'è più

#### Scenario: la striscia di tab
- **GIVEN** più tab in alto, in chiaro e in scuro
- **WHEN** la pagina scorre dietro la barra
- **THEN** né fra una tab e l'altra né oltre l'ultima si legge niente
- **WHEN** torna in cima
- **THEN** la barra non ha nessun fondo aggiunto
