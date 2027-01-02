### Requirement: KANBAN-CLOUD-PICTURES-01 — Le immagini fatte nel cloud tornano sulla card con la consegna

Una sessione di Claude Cloud non può scrivere sulla board. Quando il testo della
card chiede una prova per immagini, le istruzioni della sessione SHALL dirle di
committarle in `.topics-proof/` sul ramo di consegna e di toglierle nel commit
successivo. Alla consegna la board SHALL leggerle dalla storia del ramo (solo file
veri, con un tetto di numero e di peso) e attaccarle alla card; il ramo che atterra
non le contiene.

Una consegna dal cloud senza le immagini chieste NON SHALL entrare in review: la
prima volta SHALL tornare alla sessione col motivo; la seconda la card SHALL
lasciare il cloud per una macchina che ha un browser, oppure fermarsi con il motivo
se non ce n'è nessuna. La parola di una persona sulla card azzera il conto.

#### Scenario: consegna con le immagini
- **GIVEN** una card che chiede le immagini di confronto, lavorata nel cloud
- **WHEN** la sessione le committa in `.topics-proof/`, le toglie e consegna
- **THEN** la card entra in review con le immagini attaccate

#### Scenario: due consegne senza immagini
- **GIVEN** la stessa card, consegnata due volte senza immagini
- **THEN** la prima torna alla sessione, la seconda toglie la card dal cloud, e in nessuna delle due entra in review

> Tests: `native/server-app/src/wire/dispatcher/remote/cloud_pictures_tests.rs`,
> `native/server-remote-agents/tests/delivery_bundle.rs`, `native/server-dispatcher/src/overflow_pictures_test.rs`.
