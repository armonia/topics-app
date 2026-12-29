### Requirement: DIALOG-02 -- Un dialogo si risponde dalla tastiera con una regola sola

In ogni dialogo dell'app Esc SHALL annullare e Invio SHALL dare la risposta
principale. Una conferma SHALL dichiarare se ciò che fa si può annullare. Se non
si può (eliminare per sempre, scartare ciò che è scritto, forzare), SHALL valere
solo Cmd+Invio, Ctrl+Invio fuori dal Mac, e Invio da solo NON SHALL fare niente.
Nel dubbio la conferma SHALL dichiararsi non annullabile.

Un Invio tenuto premuto, uno dentro una composizione di testo e uno nei primi
400 ms dall'apertura NON SHALL rispondere. Con la risposta principale spenta
Invio NON SHALL fare niente. Se il fuoco è su un pulsante raggiunto con Tab,
Invio SHALL premere quel pulsante. In un campo di una riga Invio SHALL dare la
risposta principale; in uno di più righe SHALL andare a capo, e per rispondere
SHALL servire Cmd+Invio.

Con due dialoghi aperti SHALL rispondere solo quello in cima. Il tasto SHALL
essere scritto dentro il pulsante che aziona e dichiarato in `aria-keyshortcuts`;
senza tastiera il segno NON SHALL comparire. La regola sta in un posto solo,
`client/src/lib/answerKeys.ts`, e la tabella in `DESIGN.md`.

#### Scenario: una conferma che si può annullare
- **GIVEN** la domanda se archiviare una chat, aperta da più di 400 ms
- **WHEN** premo Invio
- **THEN** la chat è archiviata e il dialogo si chiude

#### Scenario: una conferma che non si può annullare
- **GIVEN** la domanda se svuotare la conversazione
- **WHEN** premo Invio
- **THEN** il dialogo resta aperto e niente viene cancellato
- **WHEN** premo Cmd+Invio
- **THEN** la conversazione è svuotata

#### Scenario: un Invio che era per ciò che c'era prima
- **WHEN** arriva un Invio entro 400 ms dall'apertura, tenuto premuto o dentro una composizione
- **THEN** il dialogo resta aperto e non risponde

#### Scenario: il fuoco su Annulla
- **GIVEN** una conferma aperta e il fuoco portato su Annulla con Tab
- **WHEN** premo Invio
- **THEN** la conferma è annullata

#### Scenario: un dialogo sopra un altro
- **GIVEN** Nuova chat con un messaggio scritto e sopra la domanda se chiudere senza salvare
- **WHEN** premo Invio
- **THEN** nessuno dei due risponde
- **WHEN** premo Cmd+Invio
- **THEN** risponde solo la domanda in cima
