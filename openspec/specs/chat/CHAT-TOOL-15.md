### Requirement: CHAT-TOOL-15 — La coda viva di una shell non muove il trascritto sopra il loader

Mentre una shell in corso riceve `stream:tool_update` (la coda scorre, righe
lunghe, righe ridisegnate con `\r`), la riga sotto gli occhi di chi legge SHALL
restare ferma al pixel con il lettore a metà chat, e con il lettore in fondo la
vista SHALL restare in fondo senza mai salire e scendere, a 784 e 430 px.

#### Scenario: la coda scorre e il trascritto sta fermo

- **GIVEN** una chat lunga con due shell chiuse e una terza in corso, con la coda aperta
- **WHEN** arrivano aggiornamenti della coda ogni mezzo secondo per 15 secondi
- **THEN** la riga ancorata non si sposta di più di 1 px e `scrollTop` non oscilla
