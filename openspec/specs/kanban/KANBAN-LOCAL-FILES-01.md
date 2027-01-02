### Requirement: KANBAN-LOCAL-FILES-01 — Una card trattenuta qui per le parole che contiene viene giudicata, una volta

Quando l'unico motivo per cui una card non può andare su un'altra macchina è un
percorso o un nome citato nel suo testo, il distributore SHALL chiedere una volta a
un modello se il lavoro deve davvero leggere o cambiare file di questa macchina. Se
la risposta è no, la card SHALL poter partire altrove; se è sì, SHALL restare qui e
dirlo nel requisito dichiarato. Se nessun modello risponde SHALL valere la regola
sul testo, come prima.

#### Scenario: un percorso citato solo come esempio
- **GIVEN** una card che cita `~/.zshrc` come sintomo di un difetto del progetto
- **WHEN** il modello risponde che i file di questa macchina non servono
- **THEN** la card non è più trattenuta qui

> Tests: `native/server-app/src/wire/dispatcher/host_ports/tests/auto_model.rs`.
