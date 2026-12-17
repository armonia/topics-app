## ADDED Requirements

### Requirement: MACHINE-37 — Il bilanciatore prezza le card sul peso misurato

Quando almeno tre giri di check completati nelle ultime 72 ore hanno una misura, il prezzo di una card standard in più SHALL essere il 90° percentile di quei picchi (il massimo per una card pesante), mai sotto il peso dell'agente da solo. Sotto le tre misure SHALL valere il listino.

#### Scenario: card standard misurate
- **GIVEN** cinque giri completati con picco di circa 1,2 GB
- **WHEN** il cancello prezza una card standard in più
- **THEN** il prezzo è circa 1,2 GB e non 4 GB

#### Scenario: una sola misura non basta
- **GIVEN** una sola misura da 0,05 GB
- **WHEN** il cancello prezza una card standard in più
- **THEN** vale il listino

#### Scenario: pavimento del prezzo
- **GIVEN** tre misure da 0,05 GB
- **WHEN** il cancello prezza una card standard in più
- **THEN** il prezzo è quello dell'agente da solo, non 0,05 GB

#### Scenario: card leggera
- **GIVEN** tre misure da 5 GB e una card senza check locali
- **WHEN** il cancello la prezza
- **THEN** paga l'agente da solo

### Requirement: MACHINE-39 — Le misure sono oneste e durano

Un giro di check interrotto SHALL NOT entrare nelle misure, una misura più vecchia di 72 ore SHALL NOT contare, e le misure SHALL sopravvivere a un riavvio del server. La riserva di una card già pesata SHALL essere il suo picco meno la lettura attuale del suo albero, mai negativa. Una card leggera SHALL pagare il prezzo della sua classe, qualunque cosa abbiano misurato le altre.

#### Scenario: giro interrotto e misure vecchie
- **GIVEN** un giro di check interrotto a metà e una misura più vecchia di 72 ore
- **WHEN** si leggono le misure
- **THEN** nessuna delle due compare

#### Scenario: riavvio
- **GIVEN** due misure registrate
- **WHEN** il server riparte
- **THEN** le due misure ci sono ancora

### Requirement: MACHINE-38 — Il peso vivo di ogni card si vede

La capacità di dispatch SHALL portare per ogni card con un albero di processi misurato la memoria attuale e il picco, e la card in corso SHALL mostrarli. Oggi l'albero è misurato mentre girano i check prima della review; mentre l'agente nativo ragiona vive dentro il server e non ha un albero suo (fase 2, card 157b364b).

#### Scenario: chip sulla card
- **GIVEN** una card con 142 MB attuali e picco di 310 MB
- **WHEN** la board disegna la card in corso
- **THEN** il chip mostra `142 MB` e il suo titolo il picco `310 MB`

### Requirement: MACHINE-40 — Ogni card mostra CPU e disco misurati, a costo dichiarato

Per ogni albero di processi di una card, il server SHALL leggere CPU e byte di disco con un campionamento unico a ogni lettura della memoria, senza un processo di monitoraggio per card, e SHALL pubblicare il costo medio di un campione. Un dato non misurabile sulla piattaforma SHALL essere assente (null), mai zero.

#### Scenario: due letture danno una velocità
- **GIVEN** un albero campionato due volte a un secondo di distanza
- **WHEN** il secondo campione è letto
- **THEN** la CPU è una percentuale maggiore di zero e il costo del campionatore è dichiarato

#### Scenario: piattaforma senza contatori
- **GIVEN** una piattaforma senza `/proc`
- **WHEN** si leggono i contatori
- **THEN** CPU e disco sono null

### Requirement: MACHINE-41 — I check pesanti aspettano fuori dal Mac e la coda si vede

Un check SHALL girare in locale solo se il picco misurato della sua card sta sotto la mediana dei picchi misurati su questa macchina; altrimenti SHALL aspettare un posto remoto (offload, nodo, CI) quando esiste. Senza posto remoto SHALL girare in locale. Il peso della coda (check in attesa, in corso, memoria che gli in attesa prenderebbero) SHALL essere nel payload di capacità.

#### Scenario: card pesante
- **GIVEN** un picco di card sopra la mediana e un posto remoto libero
- **WHEN** si decide dove gira il check
- **THEN** va in remoto

#### Scenario: nessun posto remoto
- **GIVEN** nessun posto remoto
- **WHEN** si decide dove gira il check
- **THEN** gira in locale

#### Scenario: peso della coda
- **GIVEN** due check in attesa e uno in corso
- **WHEN** si legge il peso della coda
- **THEN** conta due in attesa, uno in corso e la memoria dei picchi delle loro card

#### Scenario: la coda si vede in board
- **GIVEN** due check in attesa
- **WHEN** si guarda la colonna In progress
- **THEN** un chip mostra i check in coda e la memoria che prenderebbero
