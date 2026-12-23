### Requirement: CHAT-NAME-02 — La AI dà alla chat un nome che dice il lavoro

Al primo messaggio una chat `auto` SHALL prendere come nome provvisorio le sue
prime parole. Dopo la prima risposta la AI SHALL sostituirlo con un nome da 3 a 6
parole, nella lingua della persona, che dice il lavoro e non come comincia il
messaggio, senza emoji né virgolette. Una risposta che non è un nome SHALL
lasciare quello provvisorio, e si riprova un'altra volta.

Dopo sei messaggi della persona la AI SHALL guardare il nome una volta sola
ancora: lo cambia solo se il tema è cambiato, e poi non lo tocca più. Più
finestre aperte sulla stessa chat SHALL costare una chiamata sola.

#### Scenario: il nome dopo la prima risposta
- **GIVEN** una chat nuova che comincia con «Potresti sistemare i rimborsi di dicembre»
- **WHEN** arriva la prima risposta
- **THEN** il nome passa da «Potresti sistemare i rimborsi di» a uno che dice il lavoro

#### Scenario: il tema è cambiato
- **GIVEN** una chat con un nome dato dalla AI e sei messaggi della persona
- **WHEN** la AI la riguarda
- **THEN** il nome cambia solo se la chat parla d'altro, e dopo questa volta mai più
