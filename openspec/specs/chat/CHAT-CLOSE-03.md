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

Un'attesa `person` SHALL poter dire che la persona serve solo a lavoro finito (`after_work`). Finché la chat
ha un lavoro suo che la risveglia (un file o un processo, una pull request, una mail, un lavoro programmato una
volta) o un turno aperto, quell'attesa SHALL leggersi come `other` e NON SHALL accendere la riga, la tab o la
campanella; finito, perso o scaduto il lavoro SHALL tornare una richiesta alla persona. Con un lavoro così in
corso, un'attesa `person` che non dice se serve adesso o dopo SHALL essere rifiutata con parole su cui l'agente
può agire. Un'attesa che serve adesso SHALL restare una richiesta anche col lavoro in corso.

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

#### Scenario: La persona serve a lavoro finito
- **GIVEN** una chat che aspetta un video in calcolo e dichiara che la persona lo guarderà dopo
- **THEN** la riga non chiede niente finché il calcolo va
- **WHEN** il calcolo finisce e il turno che ne nasce si chiude, oppure l'attesa scade
- **THEN** la riga chiede alla persona di guardarlo
