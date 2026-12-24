### Requirement: ASK-14 -- Una domanda si capisce da sola e si legge tutta

La descrizione dello strumento `ask_user_question` SHALL chiedere domande
comprensibili da sole, senza rimandi a testo che il pannello non mostra. Nel
mazzo la domanda SHALL usare il ruolo `title`, le opzioni `body-lg`, le
descrizioni `prose` attenuato; «Altro», con la sua casella aperta, SHALL essere
raggiungibile anche a 375 px, e sta sotto
l'elenco delle opzioni senza coprirne nessuna, col nome e la casella sulla stessa riga. La domanda SHALL comparire anche se nasce mentre
Topics è in secondo piano (entrata spenta sotto `.anims-paused`). La riga dello
strumento SHALL mostrare un nome tradotto, mai quello grezzo.

#### Scenario: la domanda è autosufficiente per contratto
- **GIVEN** il catalogo degli strumenti
- **THEN** la descrizione di `ask_user_question` SHALL chiedere una domanda autosufficiente

#### Scenario: nata in secondo piano
- **GIVEN** le animazioni in pausa
- **WHEN** arriva una domanda
- **THEN** il mazzo SHALL essere visibile, senza animazione d'entrata

#### Scenario: «Altro» a 375 px
- **GIVEN** una domanda con quattro opzioni e descrizioni lunghe
- **WHEN** la chat è larga 375 px
- **THEN** «Altro» e la sua casella SHALL essere raggiungibili, senza scorrimento orizzontale
- **AND** l'elenco SHALL finire sopra «Altro», che non ha un fondo proprio
- **AND** il nome «Altro» e la casella SHALL stare sulla stessa riga

#### Scenario: altre opzioni da scorrere a 375 px
- **GIVEN** un elenco di opzioni più alto dello spazio che ha
- **WHEN** la chat è larga 375 px
- **THEN** il fondo dell'elenco SHALL sfumare
- **AND** ogni opzione SHALL restare raggiungibile scorrendo, anche a 375x667 con «Altro» compilato
- **AND** la sfumatura SHALL sparire quando si è in fondo
