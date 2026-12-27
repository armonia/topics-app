### Requirement: BOARD-RECUR-01 — Una richiesta senza fatti nuovi non riapre la card conclusa

Dentro la finestra di ricaduta, una richiesta arrivata dall'API della board con la
`fingerprint` di una card conclusa SHALL lasciarla chiusa quando non dice nulla che
la card non abbia già sentito, cioè quando ripete la sua descrizione oppure una
ricaduta già annotata. La card SHALL ricevere una sola nota di servizio. Con un
testo nuovo SHALL riaprirsi. Una richiesta senza descrizione SHALL riaprirla: chi
la manda può scrivere i fatti subito dopo con un PATCH, e il solo titolo non dice
che non è cambiato niente.
I controlli interni del server SHALL riaprirla anche a testo uguale: lì lo stesso
testo dopo un verde è un guasto tornato. Vale lo stesso per le card di guasto CI
(`BOARD-CURE-01`): una segnalazione ripetuta a card conclusa SHALL riaprirla.

#### Scenario: la stessa richiesta due volte
- **GIVEN** una card conclusa da poco
- **WHEN** arriva di nuovo la richiesta con la stessa descrizione
- **THEN** la card resta conclusa e porta una sola nota

#### Scenario: fatti nuovi
- **WHEN** arriva la stessa `fingerprint` con un testo che la card non ha mai sentito
- **THEN** la card torna in todo

#### Scenario: richiesta senza descrizione
- **WHEN** arriva la stessa `fingerprint` senza descrizione
- **THEN** la card torna in todo

#### Scenario: un controllo del server
- **WHEN** un controllo interno ripete lo stesso testo
- **THEN** la card torna in todo

#### Scenario: un guasto CI che torna
- **WHEN** il guasto viene segnalato di nuovo con le stesse parole
- **THEN** la card torna in todo
