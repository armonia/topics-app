### Requirement: CLITRANS-02 — L'API locale si legge senza avere il token in mano

Gli agenti non leggono il file con il token del demone. La CLI SHALL offrire
`topics api <percorso>`, che interroga il server locale in sola lettura e non
mostra mai il token. SHALL accettare solo percorsi `/api/` e `/__daemon/`.

#### Scenario: lettura di una rotta
- **WHEN** si lancia `topics api /api/version`
- **THEN** parte una GET autenticata e la risposta è stampata col token mascherato

#### Scenario: percorso fuori dall'API
- **WHEN** il percorso non comincia con `/api/` o `/__daemon/`
- **THEN** non parte nessuna richiesta
