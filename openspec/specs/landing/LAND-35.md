### Requirement: LAND-35 — Un lavoro già su main si chiude dopo il verdetto «unire», senza rivederlo da capo

Quando il land non trova niente da portare, il vuoto contro main SHALL essere
verificato sul repository a partire dal commit consegnato (antenato di main,
oppure ogni file che tocca identico su main), anche se la card non ha un
checkout su questa macchina. Con il vuoto verificato e un verdetto «unire» di un
revisore indipendente sulla consegna in review, anche il land automatico SHALL
chiudere la card in `done` con la nota; una card che una persona tiene, con una
domanda aperta, con un messaggio di una persona dopo la consegna o con il merge
spento SHALL restare in review. Un commit entrato su main e poi annullato NON
SHALL contare come vuoto verificato, anche se resta antenato di main. La prova che il lavoro è arrivato su main (antenato, merge
della card, pull request unita) NON SHALL bastare a chiudere una card se oggi
main non lo ha tutto, quando la usa il land, il ripasso a orario o una delle
spazzate su pull request unita e ramo tutto su main: il confronto SHALL essere
su tutto il lavoro del ramo dal punto in cui è partito, non sul solo ultimo
commit, e un annullamento parziale tiene la card in review. Righe della card
che main ha poi riscritto con righe nuove non sono un annullamento, e un file
binario che c'è nella consegna e su main, diverso sia da com'era prima della
card sia da come la card l'ha lasciato, è lavoro successivo. Quando è il
ripasso a orario a trovare il lavoro annullato, SHALL scriverlo nel thread. Le altre
strade di chiusura (corsa vuota di un nodo, ripartenza dalla coda CI, land in
attesa di pubblicazione) non fanno ancora questo controllo. Quando git non sa
dire se il lavoro è ancora su main, anche perché il fetch di origin fallisce,
la card NON SHALL chiudersi né essere detta annullata: il land SHALL tenere la
decisione di unire e riprovare al giro dopo, e dopo il tetto di attesa passare
a una persona. Il promemoria del nuovo tentativo SHALL restare finché il land
non è davvero accodato. Il land è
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

#### Scenario: ripasso a orario su un lavoro annullato
- **GIVEN** un commit consegnato entrato su main con un merge e poi annullato, senza alcun verdetto
- **WHEN** passa il ripasso a orario
- **THEN** la card SHALL restare in review, senza riga verde del ripasso, e il thread SHALL dire che il lavoro è stato annullato

#### Scenario: immagine aggiornata da un'altra card
- **GIVEN** una card che ha portato su main un file binario, poi aggiornato da un'altra card
- **WHEN** viene chiesto se il suo lavoro è ancora su main
- **THEN** la risposta SHALL essere che c'è

#### Scenario: giro che non può accodare il land
- **GIVEN** un land di una persona in attesa di git, e un giro che non può ancora accodarlo
- **WHEN** passa il giro successivo, senza più l'impedimento
- **THEN** il land SHALL essere accodato

#### Scenario: origin non risponde
- **GIVEN** un lavoro su main e un origin il cui fetch fallisce
- **WHEN** viene chiesto il land della card
- **THEN** la card SHALL restare in review con la decisione di unire e una nota di attesa, e SHALL chiudersi quando main torna leggibile
