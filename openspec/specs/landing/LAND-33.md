### Requirement: LAND-33 — L'approvazione chiede prima alla coda di unione

La CI di una PR non esegue gli e2e: li esegue il gruppo di merge. Alla richiesta di approvazione, e a ogni richiesta di land che non ci passa (`POST …/land`, le risposte rapide «Landa su main» e «Landa e pubblica» dalla review o dal thread), la board SHALL leggere i gruppi di merge della PR del ramo, dal più recente, e fermarsi al primo che dice qualcosa sul codice: un gruppo verde lascia passare, una caduta dell'infrastruttura non conta, un rosso del codice (`classifyEjection`) rifiuta con 409 `merge_group_red` (nome e file dei test, link alla run) se la PR porta ancora ciò che quel gruppo ha provato. Il confronto SHALL essere sul contenuto del diff, non sullo sha: un riallineamento o un rebase non cura niente. Quando il rosso nomina dei test, documenti, altri test e `scripts/` non contano come cambiamento. GitHub muto o illeggibile non trattiene l'approvazione.

`force` SHALL scavalcare il solo rifiuto: l'approvazione prosegue fino al land, e una PR uscita dalla coda, anche per `failed_checks`, SHALL tornarci una volta. Con i controlli della card rossi `force` resta quello di sempre.

I job che riassumono altri job (`unit`, `check`, `verdict`) NON SHALL dare la colpa alla card quando un job sotto spiega il rosso.

#### Scenario: gruppo caduto su un test, ramo fermo
- **GIVEN** un gruppo di merge partito dopo l'ultimo push è rosso su uno spec
- **WHEN** qualcuno approva la card
- **THEN** la risposta SHALL essere 409 con il nome dello spec e il link alla run

#### Scenario: ramo riallineato, difetto fermo
- **GIVEN** la testa della PR è cambiata ma ciò che può curare il rosso è identico a quello provato dal gruppo
- **THEN** la risposta SHALL essere ancora 409

#### Scenario: commit che tocca il difetto
- **GIVEN** il diff della PR è cambiato in un file che può curare il rosso, o il commit consegnato non è contenuto nella testa
- **THEN** l'approvazione SHALL seguire la strada di sempre

#### Scenario: approvazione forzata
- **GIVEN** un rifiuto `merge_group_red`
- **WHEN** qualcuno approva con `force`
- **THEN** la card SHALL andare al land, non in `done`, e la board SHALL rimettere in coda la PR che ne era uscita

#### Scenario: land chiesto senza approvare
- **GIVEN** un ramo già caduto e fermo
- **WHEN** qualcuno chiede il land con `POST …/land` o con la risposta rapida
- **THEN** la risposta SHALL essere lo stesso 409 e niente SHALL entrare in coda

#### Scenario: e2e saltati su un cambio del client
- **GIVEN** la PR tocca `client/src` e i job e2e della sua CI sono saltati
- **THEN** l'approvazione SHALL passare, e la risposta (`approvalWarning`) e la card SHALL dirlo

#### Scenario: solo i riassunti sono rossi per colpa di un runner
- **GIVEN** sotto `unit`, `check` e `verdict` ci sono solo job con runner perso, tempo superato o annullati
- **THEN** il rosso SHALL essere dell'infrastruttura e la PR SHALL tornare in coda una sola volta per testa, sullo stesso turno di LAND-31
