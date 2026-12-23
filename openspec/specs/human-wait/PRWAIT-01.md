### Requirement: PRWAIT-01 — Una chat che aspetta un evento di una pull request viene svegliata una volta sola, senza turni del modello nel frattempo

Una chat dichiara `wait_for_pr(repo, number, until: merged|dequeued|checks_done, scadenza)`. Il server interroga GitHub a intervalli e, all'esito o alla scadenza, sveglia la chat UNA volta con l'esito e l'ultimo stato della coda. Una PR unita o chiusa chiude ogni attesa. Mentre aspetta, nessun turno del modello gira.

#### Scenario: una PR passa da QUEUED a MERGED
- **WHEN** la PR è in coda per cinque giri di controllo e poi risulta MERGED
- **THEN** la chat riceve un solo messaggio di risveglio con l'esito, e prima non è partito nessun turno
