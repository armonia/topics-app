### Requirement: BROWSER-HISTORY-02 — An address with a secret is never kept in a history

An address that carries a sign-in code, a token, a key or a password by name SHALL
NOT be written in any history, the person's or an agent's. Those written before SHALL
go at the first read.

#### Scenario: the end of a sign-in
- **GIVEN** a page opened at an address with `code=` in it
- **WHEN** the history is read
- **THEN** the address SHALL NOT be there
