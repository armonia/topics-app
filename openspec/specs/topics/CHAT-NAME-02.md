### Requirement: CHAT-NAME-02 — La AI dà alla chat un nome che dice il lavoro

Al primo messaggio una chat `auto` SHALL prendere come nome provvisorio le sue
prime parole. Dopo la prima risposta la AI SHALL sostituirlo con un nome da 3 a 6
parole, nella lingua della persona, che dice il lavoro e non come comincia il
messaggio, senza emoji né virgolette. Il nome SHALL essere
chiesto fra due segni fissi, e tutto ciò che sta fuori si scarta: senza i segni
(un errore del servizio, una frase) la chat SHALL tenere il nome che ha. Una
risposta senza nome, o una chiamata fallita, si riprova una volta sola: dopo due
tentativi la AI non viene più chiamata, anche dopo un riavvio.

Il nome SHALL essere chiesto solo alla fine di un turno, mai aprendo una chat: le
chat vecchie con un nome automatico lo ricevono una alla volta, quando arriva la
loro prossima risposta. Una chat già lunga SHALL essere letta dall'inizio e dalla
fine, e non ha un secondo sguardo.

Dopo sei messaggi della persona la AI SHALL guardare il nome una volta sola
ancora: lo cambia solo se il tema è cambiato, e poi non lo tocca più. Più
finestre aperte sulla stessa chat SHALL costare una chiamata sola.

#### Scenario: il nome dopo la prima risposta
- **GIVEN** una chat nuova che comincia con «Potresti sistemare i rimborsi di dicembre»
- **WHEN** arriva la prima risposta
- **THEN** il nome passa da «Potresti sistemare i rimborsi di» a uno che dice il lavoro

#### Scenario: il servizio risponde con un errore
- **GIVEN** una chat nuova col nome provvisorio
- **WHEN** alla richiesta del nome arriva «service error HTTP 500», per quattro turni
- **THEN** il nome resta quello provvisorio e le chiamate alla AI sono due

#### Scenario: una chat vecchia col nome automatico
- **GIVEN** una chat di prima chiamata con le sue prime parole
- **WHEN** la riapro
- **THEN** nessuna richiesta alla AI parte
- **WHEN** arriva una nuova risposta
- **THEN** la AI le dà il nome

#### Scenario: il tema è cambiato
- **GIVEN** una chat con un nome dato dalla AI e sei messaggi della persona
- **WHEN** la AI la riguarda
- **THEN** il nome cambia solo se la chat parla d'altro, e dopo questa volta mai più
