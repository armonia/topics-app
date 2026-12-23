### Requirement: CTX-LAYERS-01 — Una misura e un vocabolario per il contesto

Topics SHALL raccontare ciò che il modello legge con sei strati, sempre gli stessi e nello
stesso ordine: Base di Topics, Regole dell'utente, Agente, Strumenti, Memoria, Turno.
`GET /api/context/analyze` SHALL dare lo strato di ogni fonte e il totale di ogni strato,
contando le fonti accese che entrano nel budget, e la somma dei sei SHALL essere
`totalTokens`. L'ispettore di una chat e Sistema > Harness aperto su quella chat SHALL
disegnare quei totali e nessun altro. La pagina dell'agente SHALL usare gli stessi nomi, lo
stesso raggruppamento e lo stesso modo di scrivere i token della vista Harness degli agenti.

#### Scenario: gli stessi numeri nell'ispettore e in Harness
- **GIVEN** una chat con un prompt di sistema
- **WHEN** l'utente apre l'ispettore e da lì «Apri in Harness»
- **THEN** le due viste mostrano i sei strati nello stesso ordine
- **AND** il peso di ogni strato è lo stesso

#### Scenario: una fonte spenta esce subito dal conto
- **GIVEN** una chat già analizzata
- **WHEN** l'utente spegne una fonte
- **THEN** l'analisi successiva toglie il suo peso dallo strato, senza aspettare una cache

#### Scenario: uno strato vuoto resta visibile
- **GIVEN** una chat senza file allegati né messaggi appuntati
- **WHEN** l'utente apre l'ispettore
- **THEN** lo strato Turno c'è e dice che cresce a ogni turno

#### Scenario: ritorno agli agenti
- **GIVEN** Harness aperto su una chat
- **WHEN** l'utente preme il pulsante di ritorno
- **THEN** vede i pesi degli agenti dei canali
