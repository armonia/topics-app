### Requirement: LAND-35 — Un lavoro già su main si chiude dopo il verdetto «unire», senza rivederlo da capo

Quando il land non trova niente da portare, il vuoto contro main SHALL essere
verificato sul repository a partire dal commit consegnato (antenato di main,
oppure ogni file che tocca identico su main), anche se la card non ha un
checkout su questa macchina. Con il vuoto verificato e un verdetto «unire» di un
revisore indipendente sulla consegna in review, anche il land automatico SHALL
chiudere la card in `done` con la nota; una card che una persona tiene, con una
domanda aperta, con un messaggio di una persona dopo la consegna o con il merge
spento SHALL restare in review. Un commit entrato su main e poi annullato NON
SHALL contare come vuoto verificato, anche se resta antenato di main. Nessuna
prova che il lavoro è su main (antenato, merge della card, pull request unita)
SHALL chiudere una card se oggi main non lo ha tutto: il confronto SHALL essere
su tutto il lavoro del ramo dal punto in cui è partito, non sul solo ultimo
commit, e un annullamento parziale o non leggibile tiene la card in review. Righe
della card che main ha poi riscritto con righe nuove non sono un annullamento.
Lo stesso vale per le spazzate che chiudono una card su una pull request unita o
sul ramo tutto su main. Il land è
automatico quando lo è la decisione registrata sulla card, anche se chiesto dopo
la fase CI. Un verdetto e un «niente da atterrare» valgono per il commit che
hanno giudicato: un commit consegnato dopo, nello stesso giro di review, NON
SHALL ereditarli. Con il vuoto non verificabile la card SHALL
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

#### Scenario: commit annullato
- **GIVEN** un commit consegnato entrato su main con un merge e poi annullato, con un «Verdetto: unire»
- **WHEN** il land non trova niente da portare
- **THEN** la card SHALL restare in review e la nota SHALL dire che il commit è stato annullato

#### Scenario: verdetto ritirato durante la fase CI
- **GIVEN** un land automatico in fase CI e un «Verdetto: rimandare» scritto intanto dallo stesso revisore
- **WHEN** il land non trova niente da portare
- **THEN** la card SHALL restare in review

#### Scenario: commit nuovo nello stesso giro
- **GIVEN** una card in review il cui commit è già stato giudicato e trovato senza niente da atterrare
- **WHEN** viene registrato un commit diverso
- **THEN** il verdetto di prima NON SHALL chiudere la card e il commit nuovo SHALL poter essere rivisto

#### Scenario: annullato dopo una prova di arrivo
- **GIVEN** un lavoro entrato su main con un merge o con lo squash di una pull request, di uno o più commit, poi annullato tutto o in parte
- **WHEN** viene chiesto il land della card
- **THEN** la card SHALL restare in review e la nota SHALL dire che il lavoro è stato annullato

#### Scenario: lavoro ancora su main
- **GIVEN** un lavoro entrato su main che nessuno ha tolto, anche se main ha poi riscritto le sue righe
- **WHEN** viene chiesto il land della card
- **THEN** la card SHALL passare a `done`
