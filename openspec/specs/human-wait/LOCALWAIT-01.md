### Requirement: LOCALWAIT-01 — Una chat che aspetta un fatto locale viene svegliata una volta sola, senza turni del modello nel frattempo

Una chat dichiara `wait_for_local` con uno solo fra `path` (il file esiste, contiene un testo, o cambia), `pid` e `launchd_label`, e una scadenza obbligatoria. Il server guarda a intervalli e, all'esito o alla scadenza, sveglia la chat UNA volta. Mentre aspetta, nessun turno del modello gira. Se l'evento c'è già alla dichiarazione, lo dice la risposta e non parte nessuna sveglia. L'attesa resta a un riavvio del server, si vede nella chat e nella lista delle attese, e si annulla da lì o con `cancel_local_wait`.

#### Scenario: un file compare dopo la fine del turno
- **WHEN** la chat dichiara l'attesa su un file, il turno finisce e poi il file compare
- **THEN** la chat riceve un solo messaggio con l'esito, e prima non è partita nessuna richiesta al modello

#### Scenario: un processo finisce
- **WHEN** il processo atteso termina
- **THEN** la chat riceve un solo messaggio con l'esito

#### Scenario: la scadenza passa senza l'evento
- **WHEN** la scadenza arriva
- **THEN** la chat riceve un solo messaggio che dice la scadenza e l'ultimo stato visto

#### Scenario: la scadenza è scritta senza fuso orario
- **WHEN** l'agente scrive data e ora senza fuso
- **THEN** vale l'ora della macchina, su entrambi i server; una data senza ora è mezzanotte UTC, un fuso scritto vale com'è scritto

#### Scenario: l'attesa è annullata
- **WHEN** la persona o l'agente la annulla
- **THEN** nessun messaggio arriva

#### Scenario: la chat è occupata quando le attese scattano
- **WHEN** venti attese scattano mentre la chat ha un turno in corso
- **THEN** nessuna richiesta parte verso la rotta della chat finché il turno non finisce, e poi parte un messaggio solo che le nomina tutte

#### Scenario: attese di tipo diverso in coda
- **WHEN** la chat ha in coda la sveglia di un file, di una pull request e di una mail
- **THEN** riceve un messaggio solo con tutte e tre

#### Scenario: annullata dopo lo scatto
- **WHEN** l'attesa è scattata, il suo messaggio non è ancora in chat e la si annulla
- **THEN** l'attesa è segnata `dropped`, lo strumento risponde che la sveglia non arriverà e nessun messaggio arriva (vale anche per l'attesa di una mail fatta da una chat)

### Requirement: LOCALWAIT-02 - A wait for a process ends with that process, not with the clock

A wait for a pid SHALL know its process by something no correction of the clock moves. On Linux
that is the boot and the kernel tick it started at: the start time `ps` tells there follows the
boot time, which is worked out from the clock again at every look.

#### Scenario: the clock is corrected while a process is waited for
- **GIVEN** a wait for a process that is running
- **WHEN** the clock of the machine is corrected by seconds
- **THEN** nobody SHALL be woken until the process ends, or its pid is another process's
