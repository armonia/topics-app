### Requirement: PROMPT-05 — Una chat nativa con un progetto ha le sue regole di lavoro sui file

Il system di una chat con un progetto SHALL dire al modello di guardare ciò che un comando può cancellare o riscrivere (copiandolo quando non si può ricreare), di verificare con un comando un risultato verificabile prima di dichiararlo, e di riportare i fallimenti come sono. Senza progetto, e per il coordinatore, le regole SHALL mancare.

#### Scenario: Recupero di un file che non si può ricreare

- **WHEN** una chat nativa con un progetto riceve un messaggio
- **THEN** il system inviato all'API contiene le regole di lavoro
