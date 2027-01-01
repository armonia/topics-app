### Requirement: CHAT-CLOSE-05 - Un turno finito resta finito, e una lettura a metà si corregge da sola

Chi legge la riga di una risposta e la riscrive (la risposta data a una domanda, un permesso, il salvataggio periodico del testo) SHALL farlo in una sola transazione: un turno che finisce nel frattempo SHALL restare finito, col suo ultimo testo. Una riga letta ancora a metà quando nessuno lavora più SHALL non valere come definitiva: il server la rilegge da solo entro pochi secondi e, se il turno era finito bene, SHALL mandare la correzione a chi guarda, senza ricaricare. Un turno interrotto davvero (errore, fermata, riavvio) SHALL restare segnato, con «Riprendi».

#### Scenario: la risposta a una domanda e la fine del turno insieme
- **GIVEN** una chat ferma su una domanda
- **WHEN** la persona risponde e il turno finisce mentre la risposta si sta scrivendo sulla riga
- **THEN** la riga SHALL dire che il turno è finito bene e contenere le ultime parole
- **AND** la chat SHALL non mostrare «Ferma: turno interrotto a metà»

#### Scenario: una riga letta mentre si chiude
- **GIVEN** una riga ancora a metà e nessun turno in corso
- **WHEN** la scrittura finale arriva dopo
- **THEN** le finestre SHALL ricevere lo stato corretto senza ricaricare

#### Scenario: un turno interrotto davvero
- **GIVEN** un turno finito con un errore, fermato o tagliato da un riavvio
- **WHEN** la riga è chiusa
- **THEN** la chat SHALL restare «Ferma: turno interrotto a metà», con «Riprendi»
