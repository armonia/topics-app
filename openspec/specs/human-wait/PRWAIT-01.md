### Requirement: PRWAIT-01 — Una chat che aspetta un evento di una pull request viene svegliata una volta sola, senza turni del modello nel frattempo

Una chat dichiara `wait_for_pr(repo, number, until: merged|dequeued|checks_done, scadenza)`. Il server interroga GitHub a intervalli e, all'esito o alla scadenza, sveglia la chat UNA volta con l'esito e l'ultimo stato della coda. Una PR unita o chiusa chiude ogni attesa. Mentre aspetta, nessun turno del modello gira.

Una chat ha UNA attesa aperta per pull request ed evento. Richiesta di nuovo, l'attesa aperta prende la scadenza nuova e tiene il suo id; righe doppie già presenti (scritte prima, o arrivate con un passaggio di consegne) diventano una sola, la più vecchia, con la scadenza più lunga.

#### Scenario: la stessa attesa richiesta due volte
- **WHEN** una chat con un'attesa aperta su una PR richiama `wait_for_pr` con lo stesso evento
- **THEN** resta una sola attesa, con la scadenza nuova, e all'esito parte un solo risveglio

#### Scenario: una PR passa da QUEUED a MERGED
- **WHEN** la PR è in coda per cinque giri di controllo e poi risulta MERGED
- **THEN** la chat riceve un solo messaggio di risveglio con l'esito, e prima non è partito nessun turno

La chat ritira la sua attesa con `cancel_pr_wait`: non parte nessuna sveglia, anche se l'attesa è già scattata e il suo messaggio non è ancora in chat, e la chiusura della chat non la elenca più. La risposta di `declare_close_state` nomina lo strumento per ritirare ogni attesa ancora in piedi.

#### Scenario: attesa ritirata mentre è aperta
- **WHEN** la chat ritira l'attesa e poi la PR viene unita
- **THEN** non arriva nessun messaggio e `declare_close_state(closable)` non la elenca

#### Scenario: attesa ritirata dopo lo scatto
- **WHEN** l'attesa è scattata, il suo messaggio non è ancora in chat e la chat la ritira
- **THEN** l'attesa è segnata `dropped`, nessun messaggio arriva e `declare_close_state(closable)` non la elenca

`checks_done` scatta solo quando nessun controllo del commit di testa è in coda o in corso. L'esito sui controlli è quello degli obbligatori (se non ce ne sono, di tutti), e il messaggio nomina i controlli non verdi distinguendo fallito da annullato e obbligatorio da non obbligatorio. Se i controlli non si leggono, una PR unita o uscita dalla coda sveglia lo stesso (controlli UNKNOWN), mentre `checks_done` continua ad aspettare.

#### Scenario: un controllo non obbligatorio è annullato e gli obbligatori sono verdi
- **WHEN** tutti i controlli sono conclusi, l'obbligatorio è verde e un non obbligatorio è annullato
- **THEN** l'esito è SUCCESS, non FAILURE, e il messaggio nomina il controllo annullato

#### Scenario: un controllo obbligatorio è fallito
- **WHEN** tutti i controlli sono conclusi e un obbligatorio è fallito
- **THEN** l'esito è FAILURE e il messaggio lo nomina

#### Scenario: un controllo è rosso e un altro è ancora in corso
- **WHEN** l'attesa è `checks_done`
- **THEN** l'attesa resta aperta
