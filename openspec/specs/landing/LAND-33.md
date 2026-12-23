### Requirement: LAND-33 — L'approvazione chiede prima alla coda di unione

La CI di una PR non esegue gli e2e: li esegue il gruppo di merge. Alla richiesta di approvazione la board SHALL leggere i gruppi di merge della PR del ramo partiti dopo il push della testa attuale, dal più recente, e fermarsi al primo che dice qualcosa sul codice: un gruppo verde lascia passare, un rosso del codice (`classifyEjection`) rifiuta con 409 `merge_group_red`, con nome e file dei test e link alla run, una caduta dell'infrastruttura non conta. `force` SHALL scavalcare il rifiuto come per i controlli rossi della card. GitHub muto o illeggibile non trattiene l'approvazione.

I job che riassumono altri job (`unit`, `check`, `verdict`) NON SHALL dare la colpa alla card quando un job sotto spiega il rosso.

#### Scenario: gruppo caduto su un test, ramo fermo
- **GIVEN** un gruppo di merge partito dopo l'ultimo push è rosso su uno spec
- **WHEN** qualcuno approva la card
- **THEN** la risposta SHALL essere 409 con il nome dello spec e il link alla run

#### Scenario: commit nuovo dopo la caduta
- **GIVEN** la testa della PR è stata spinta dopo il gruppo rosso, o il commit consegnato non è contenuto nella testa
- **THEN** l'approvazione SHALL seguire la strada di sempre

#### Scenario: e2e saltati su un cambio del client
- **GIVEN** la PR tocca `client/src` e i job e2e della sua CI sono saltati
- **THEN** l'approvazione SHALL passare, e la risposta (`approvalWarning`) e la card SHALL dirlo

#### Scenario: solo i riassunti sono rossi per colpa di un runner
- **GIVEN** sotto `unit`, `check` e `verdict` ci sono solo job con runner perso, tempo superato o annullati
- **THEN** il rosso SHALL essere dell'infrastruttura e la PR SHALL tornare in coda una sola volta per testa, sullo stesso turno di LAND-31
