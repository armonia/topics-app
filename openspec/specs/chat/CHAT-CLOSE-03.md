### Requirement: CHAT-CLOSE-03 - L'agente dichiara la chiusura come dato

L'agente SHALL poter dichiarare a fine lavoro, con lo strumento `declare_close_state`, che la
chat è `closable` oppure `waiting`, con un motivo breve e attese tipizzate: `pr` (repository e
numero), `card`, `person`, `time`. Una dichiarazione malformata SHALL essere rifiutata con parole
su cui l'agente può agire, e quella precedente SHALL restare. La risposta SHALL elencare ciò che
trattiene ancora la chat.

Le attese dichiarate SHALL restare fino alla dichiarazione successiva: un messaggio scritto dopo,
come un riepilogo, SHALL NOT scioglierle. Se dopo la dichiarazione la persona scrive e l'agente
risponde che la chat si può chiudere, SHALL cadere le sole attese che nessuno può verificare
(persona, orario), non quelle su pull request e card. Una dichiarazione `closable` invece SHALL
decadere come dice CHAT-CLOSE-02: non è una promessa su ciò che succede dopo.

Una pull request solo nominata SHALL essere controllata dal server senza svegliare la chat.

#### Scenario: Riepilogo dopo la dichiarazione
- **GIVEN** una chat che ha dichiarato di aspettare una pull request e una persona
- **WHEN** l'agente scrive un riepilogo, con o senza «puoi chiuderla»
- **THEN** le due attese restano

#### Scenario: La pull request dichiarata viene unita
- **GIVEN** una chat che ha dichiarato di aspettare solo una pull request
- **WHEN** GitHub la dà unita
- **THEN** la chat diventa `closable` senza che parta un turno

#### Scenario: Qualcosa arriva dopo la dichiarazione
- **GIVEN** una chat dichiarata `closable`
- **WHEN** una persona scrive da un canale, oppure un risveglio porta «i controlli sono rossi», e l'agente risponde senza dire che ha finito
- **THEN** lo stato è `undeclared` e la chat non si archivia da sola
