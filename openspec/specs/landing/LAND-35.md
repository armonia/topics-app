### Requirement: LAND-35 — Un lavoro già su main si chiude dopo il verdetto «unire», senza rivederlo da capo

Quando il land non trova niente da portare, il vuoto contro main SHALL essere
verificato sul repository a partire dal commit consegnato (antenato di main,
oppure ogni file che tocca identico su main), anche se la card non ha un
checkout su questa macchina. Con il vuoto verificato e un verdetto «unire» di un
revisore indipendente sulla consegna in review, anche il land automatico SHALL
chiudere la card in `done` con la nota; una card che una persona tiene, con una
domanda aperta, con un messaggio di una persona dopo la consegna o con il merge
spento SHALL restare in review. Con il vuoto non verificabile la card SHALL
restare in review, e sullo stesso commit già giudicato NON SHALL partire un'altra
revisione.

#### Scenario: consegna da nodo a diff vuoto
- **GIVEN** una card in review senza checkout, il cui commit consegnato ha sui suoi file lo stesso contenuto di main, e un revisore che ha scritto «Verdetto: unire»
- **WHEN** il land automatico non trova niente da portare
- **THEN** la card SHALL passare a `done` con la nota «Niente da fondere»

#### Scenario: vuoto non verificabile
- **GIVEN** la stessa consegna, con main che ha poi cambiato quei file
- **WHEN** il land non trova niente da portare e il ripasso a orario è acceso
- **THEN** la card SHALL restare in review e NON SHALL partire una revisione sullo stesso commit
