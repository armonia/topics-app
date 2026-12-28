### Requirement: OUTBOUND-06 — Una conferma dice sempre che fine ha fatto

Sul riquadro di una conferma d'invio il campo libero SHALL chiamarsi «Non inviare
e scrivi all'agente»: ciò che vi si scrive NON SHALL far partire niente, SHALL
arrivare all'agente, e la riga SHALL dire «Non è partito niente».

Una conferma Google il cui turno è morto (riavvio del server, fine o
interruzione del turno) NON SHALL restare in attesa: nessuno può più eseguirla.
La riga SHALL chiudersi con «Scaduta, non è partito niente», senza riquadro
cliccabile, e SHALL offrire «Richiedila», che chiede all'agente di riproporla.
Un clic arrivato tardi SHALL ricevere quella stessa risposta e NON SHALL finire
in un errore del provider. Le mail NON SHALL scadere: le spedisce il loro
registro (OUTBOUND-03). I due server SHALL comportarsi allo stesso modo.

#### Scenario: testo libero su una conferma
- **GIVEN** una conferma in attesa
- **WHEN** la persona scrive un testo invece di premere «Conferma»
- **THEN** niente SHALL partire
- **AND** la riga SHALL dire «Non è partito niente»

#### Scenario: conferma Google e server riavviato
- **GIVEN** una conferma Google in attesa di un turno che non esiste più
- **WHEN** il server riparte
- **THEN** la riga NON SHALL avere un riquadro cliccabile
- **AND** il tasto «Richiedila» SHALL far aprire una conferma nuova
