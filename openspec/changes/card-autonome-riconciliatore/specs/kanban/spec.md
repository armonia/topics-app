## ADDED Requirements

### Requirement: KANBAN-RECON-01 — Il riconciliatore decide dallo stato, non dall'evento

A ogni giro il server SHALL leggere per ogni card aperta lo stato vero (ramo, PR, controlli, coda, turno vivo, macchina, quota) e SHALL decidere al massimo un passo successivo con una funzione pura di quello stato. Un fatto che non si riesce a leggere SHALL valere «non so» e SHALL NOT far scattare un'azione distruttiva. Solo il server primario SHALL eseguire azioni.

#### Scenario: evento perso
- **GIVEN** una consegna il cui evento di fine turno non è mai arrivato
- **WHEN** parte il giro successivo
- **THEN** la card riceve il passo che il suo stato chiede

#### Scenario: fatto non leggibile
- **GIVEN** git non risponde sullo stato del ramo
- **WHEN** il riconciliatore valuta la card
- **THEN** non rimanda, non unisce e scrive il motivo con un'ora di ripresa

### Requirement: KANBAN-RECON-02 — Ogni azione si può ripetere senza danni

Ogni azione SHALL avere una chiave (card, passo, commit, numero del giro) scritta nel database prima dell'effetto. Dopo un riavvio il riconciliatore SHALL verificare sullo stato se l'effetto c'è già prima di rifarlo. Nessuna coda di lavoro SHALL vivere solo in memoria.

#### Scenario: riavvio a metà di ogni tappa
- **GIVEN** un riavvio tra la scrittura della chiave e l'esito, per ognuna di: avvio agente, misura dei controlli, revisione, rimando, rilancio CI, rifacimento base, unione, chiusura
- **WHEN** il server riparte
- **THEN** l'effetto avviene esattamente una volta e nessuna card resta senza passo successivo
