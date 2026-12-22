### Requirement: MSEL-13: Il catalogo e la finestra seguono la lista ufficiale dei modelli

Il catalogo di Claude Code SHALL essere l'unione di ciò che la scansione del
binario trova e degli id della lista ufficiale (`GET /v1/models`) che i byte del
binario contengono: un id che conosce solo l'API SHALL NOT essere offerto sulla
CLI. La scansione SHALL trovare anche gli id incollati alla stringa successiva.
La finestra di contesto dichiarata dalla lista (`max_input_tokens`) SHALL
valere per i modelli di `topics` e `claude-code` prima della tabella scritta a
mano; senza lista resta la tabella. Gli alias `opus`, `sonnet`, `haiku`,
`fable` SHALL risolvere all'id più recente servito, con `CLAUDE_NEWEST` come
minimo, così una nuova versione non chiede una modifica al codice.

#### Scenario: id incollati nel binario
- **GIVEN** un binario con `claude-haiku-5-5claude-sonnet-5-5anthropic.` e `inderclaude-sonnet-5[1m]claude-sonnet-5-6tier_8_40`
- **WHEN** Topics legge il catalogo di Claude Code
- **THEN** il catalogo contiene `claude-sonnet-5-6`, `claude-sonnet-5-5` e `claude-haiku-5-5`

#### Scenario: finestra dichiarata
- **GIVEN** la lista ufficiale dichiara 1000000 token per `claude-opus-5-6`
- **WHEN** il selettore mostra la finestra di `claude-opus-5-6` senza `[1m]`
- **THEN** mostra 1M, non 200K
