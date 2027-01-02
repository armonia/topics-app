### Requirement: LAND-37 — Un land non porta su main due metà mai provate insieme

Dove GitHub non unisce da sola la pull request della card (niente coda, main
andato avanti), prima di unire in locale il land SHALL confrontare i file che la
card cambia con quelli che main ha cambiato da quando il ramo è partito. Se ce
n'è almeno uno in comune, oppure git non sa elencarli, e la pull request ha dei
controlli verdi o in corso, il land NON SHALL unire: SHALL pubblicare il ramo già
riallineato, lasciare la card in review con la decisione e scrivere che main è
cambiato negli stessi file e che la card atterra da sola sul verde nuovo. Se i
file non si toccano, o la pull request non ha controlli, il land SHALL unire come
prima. Dove c'è la coda di unione non cambia niente.

Un land di una persona rimasto in attesa SHALL essere richiesto di nuovo a ogni
ripasso, anche dopo un riavvio del server e su una board senza fase CI.

#### Scenario: stessa chiave aggiunta due volte
- **GIVEN** due rami che cambiano lo stesso file, ognuno verde da solo, e il primo già su main
- **WHEN** una persona chiede il land del secondo
- **THEN** main non si muove e il ramo riallineato va su origin, dove i controlli girano sull'insieme
- **AND** sul verde nuovo la card atterra senza un altro gesto

#### Scenario: file diversi
- **GIVEN** main andato avanti su file che la card non cambia
- **THEN** il land unisce subito

> Tests: `native/server-landing/src/auto_merge/tests/land.rs`, `native/server-landing/src/flow/tests.rs`,
> `native/server-app/src/wire/landing/tests/pulls.rs`.
