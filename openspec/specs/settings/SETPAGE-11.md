### Requirement: SETPAGE-11 — I dispositivi, le macchine e gli accessi si gestiscono nella sezione Dispositivi

La sezione Dispositivi SHALL mostrare in evidenza quello che si sta usando (nome, versione,
dove stanno i dati, «Rinomina» se è un dispositivo appaiato), poi gli altri, ognuno con che
cos'è («Safari, iOS», «App, macOS») e quando è stato visto, «Revoca» con conferma in linea col fuoco su
«Annulla», un «⋯» con «Rinomina», l'indirizzo del primo
accesso (USERMENU-04) e, quando le persone sono più di una, «Di chi è», e i revocati
sotto un titolo loro. A colonna unica (telefono) anche «Revoca» SHALL stare nel «⋯».
«Collega» SHALL dire sul posto come si collega un altro dispositivo. Le macchine SHALL mostrare
prima chi chiede di entrare, poi ogni computer col suo stato e i posti, con «Aggiungi»; una spesa
SHALL essere detta in percentuale del tetto, mai in valuta. Gli accessi SHALL dire stato e ultimo
controllo di ognuno, con «Rinnova» e «Aggiungi».

#### Scenario: Revocare dalla pagina
- **GIVEN** un telefono appaiato
- **WHEN** premo «Revoca» sulla sua riga
- **THEN** la riga chiede conferma e il fuoco è su «Annulla»
- **WHEN** confermo
- **THEN** il telefono passa fra i revocati

#### Scenario: Un elenco che non si legge
- **GIVEN** la route dei dispositivi non risponde
- **WHEN** apro la sezione
- **THEN** dice che non riesce a leggere l'elenco e offre «Riprova»
