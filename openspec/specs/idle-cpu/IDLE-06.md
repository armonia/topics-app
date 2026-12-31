### Requirement: IDLE-06 - Il server non rilegge ciò che non è cambiato

I giri periodici del server SHALL costare in proporzione a ciò che è cambiato, non a ciò che
esiste. In particolare:

- una scrittura in una cartella che git ignora SHALL NOT ricalcolare lo stato git del progetto,
  mentre `files:changed` continua a partire;
- i recuperi periodici del dispatcher SHALL interrogare solo le board su cui c'è una card da
  recuperare, e SHALL NOT aprire una scrittura quando non ce n'è nessuna;
- il verdetto di chiusura SHALL NOT rileggere i messaggi di una chat che non si è mossa;
- sapere quali card finite sono pubblicate SHALL costare un numero di comandi git che non dipende
  da quante sono le card.

Una cosa che cambia SHALL essere vista allo stesso momento di prima. Ogni filo del server che vive
a lungo SHALL avere un nome, perché una misura dica di chi è il consumo.

#### Scenario: il database del server sta dentro il suo progetto
- **GIVEN** un progetto con una cartella ignorata da git in cui qualcuno scrive di continuo
- **WHEN** si scrive solo lì
- **THEN** non parte nessun ricalcolo dello stato git
- **AND** al primo file seguito da git che cambia, il ricalcolo parte subito

#### Scenario: nessuna card da recuperare
- **GIVEN** delle board con card, nessuna parcheggiata
- **WHEN** passano cinque giri del dispatcher
- **THEN** non viene fatta nessuna domanda sulle board
- **AND** una card parcheggiata dopo è ripresa al giro successivo

#### Scenario: chat ferme
- **GIVEN** delle chat dichiarate chiudibili e ferme
- **WHEN** passano venti giri del verdetto
- **THEN** i loro messaggi non vengono riletti
- **AND** un messaggio nuovo cambia il verdetto al giro successivo

#### Scenario: trenta card finite
- **GIVEN** una board con trenta card finite nelle versioni aperte
- **WHEN** si chiede quali sono pubblicate
- **THEN** i comandi git sono al più dieci
