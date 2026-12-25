### Requirement: CLITRANS-02 — L'API locale si legge senza avere il token in mano

Gli agenti non leggono il file con il token del demone. La CLI SHALL offrire
`topics api <percorso>`, che interroga il server locale in sola lettura e non
mostra mai il token. SHALL leggere solo un elenco di rotte che non portano segreti, senza query.

#### Scenario: lettura di una rotta
- **WHEN** si lancia `topics api /api/version`
- **THEN** parte una GET autenticata e la risposta è stampata col token mascherato

#### Scenario: rotta non in elenco
- **WHEN** il percorso non è in elenco, anche se comincia con `/api/`
- **THEN** non parte nessuna richiesta
