### Requirement: CHAT-USAB-05 — La riga di stato del messaggio dice poche cose, e il consumo in quota

La riga di stato di un messaggio finito SHALL mostrare a riposo ora, durata e consumo, ciascuno con la sua icona (per il consumo il marchio di chi ha fatto il modello) e separati solo da spazio, senza hover, focus o tap, su desktop e touch. Al passaggio o al focus SHALL comparire sulla stessa riga modello, token letti, token prodotti e velocità, senza cambiare altezza né spostare niente. Un clic sui numeri SHALL aprire il dettaglio, che sul telefono è un foglio. La riga SHALL offrire la copia solo sui messaggi senza barra delle azioni (i raggruppati), dove niente altro copia.

Il consumo SHALL essere la percentuale stimata della settimana di un account; senza storico della quota SHALL essere in token; solo su una chiave API a consumo SHALL essere in valuta. L'unità SHALL sceglierla un componente solo (`UsageAmount`). La quota di un messaggio SHALL essere i punti persi dagli account in quell'ora per il suo peso diviso il peso di tutta l'ora; nell'ora in corso SHALL valere il rapporto delle ultime 24 ore. Senza letture non c'è numero: un'ora in cui nessun account Claude è stato letto, la prima dopo un buco e quella in cui un account torna letto dopo ore SHALL restare senza quota; un'ora letta senza salita SHALL usare il rapporto delle ultime 24 ore, mai zero. Un endpoint diretto a consumo SHALL NOT contare nella settimana di un account, qualunque modello serva.

#### Scenario: Riga di stato a riposo
- **GIVEN** un turno finito in 5,3s che ha preso lo 0,31% della settimana di un account
- **WHEN** il messaggio è mostrato, senza che il puntatore lo tocchi, a 1440 e a 375 di larghezza
- **THEN** la riga è alta 14 px e mostra ora, «5,3s» e «≈0,31% sett.», senza «·» e senza dollari
- **AND** a 375 nessuna voce esce dal bordo della finestra

#### Scenario: Passaggio e clic
- **GIVEN** la stessa riga, con 88k token letti di cui 87k da cache e 1,4k prodotti
- **WHEN** il puntatore ci passa sopra
- **THEN** compaiono modello, «88 k token letti», «1,4 k token prodotti», e nessuna voce a riposo si sposta
- **WHEN** si clicca sui numeri
- **THEN** il dettaglio scorpora i token freschi, quelli riletti dalla cache, quelli scritti in cache e quelli prodotti

#### Scenario: Unità del consumo
- **WHEN** la quota stimata è 0,04 · 1 · 12,34
- **THEN** la riga e il dettaglio dicono «≈0,04% sett.» · «≈1,0% sett.» · «≈12,3% sett.»
- **WHEN** è sotto 0,01
- **THEN** dicono «<0,01% sett.»
- **WHEN** il messaggio non ha storico della quota, o il modello non è di un account Claude
- **THEN** la riga conta i token, mai i dollari
- **WHEN** la chat usa una chiave API a consumo
- **THEN** la riga mostra la spesa in valuta

#### Scenario: Stessa unità ovunque
- **WHEN** un'altra superficie mostra un consumo che conosce solo a listino (azioni, card, tetti, dashboard, account, progetti)
- **THEN** lo scrive in quota coi punti per dollaro misurati sugli ultimi 7 giorni, e senza storico in token o con un trattino
- **AND** il denaro resta solo per le chiavi API a consumo, i crediti API prepagati e i server a noleggio, e un test fallisce se compare altrove
- **AND** le etichette sopra quei valori dicono quota o consumo, mai costo o spesa

#### Scenario: Le frasi scritte dal server
- **GIVEN** un tetto salvato in centesimi che ferma una card, la coda, un progetto o un sotto-agente
- **WHEN** il server scrive la frase sulla card, nell'avviso o alla chat madre
- **THEN** consumo e tetto sono in quota con lo stesso formato del client, e la soglia salvata non cambia
- **WHEN** il rapporto punti per dollaro manca
- **THEN** la frase dice i token, e senza token dice solo che il tetto è passato, mai la valuta

#### Scenario: Il rapporto punti per dollaro
- **GIVEN** uno storico della quota con salite negli ultimi 7 giorni
- **WHEN** una superficie chiede il rapporto, anche come prima richiesta dopo un avvio
- **THEN** la rotta aspetta la prima lettura e risponde i punti persi diviso il listino degli stessi 7 giorni
- **WHEN** lo storico manca, è vuoto o ha solo salite più vecchie di 7 giorni
- **THEN** risponde `null`, mai zero

#### Scenario: Le scelte del limite al telefono
- **GIVEN** il menu di un progetto a 375 px
- **THEN** le scelte del limite stanno su due righe e nessuna è troncata

#### Scenario: Un tetto si legge in quota e non si sposta da solo
- **GIVEN** un tetto salvato in centesimi e un rapporto punti per dollaro che cambia
- **WHEN** la casella mostra la quota e si esce senza scrivere
- **THEN** il tetto salvato resta identico
- **WHEN** si scrive una quota diversa
- **THEN** il tetto viene salvato in centesimi al rapporto di quel momento

#### Scenario: Senza letture la riga tace
- **GIVEN** uno storico appena nato, con le sole letture di Codex, o con le letture ferme da ore
- **WHEN** un messaggio Claude cade in un'ora non letta, o nella prima dopo il buco
- **THEN** la riga dice i token, mai «<0,01% sett.» né i punti di tutto il buco

#### Scenario: La riga da tastiera
- **WHEN** Tab porta il fuoco sui numeri della riga
- **THEN** compaiono le voci del passaggio, Invio apre il dettaglio, Esc lo chiude e il fuoco torna sui numeri

#### Scenario: Le quote di un'ora tornano
- **GIVEN** più messaggi Claude nella stessa ora, anche di chat senza transcript collegato
- **WHEN** gli account hanno perso 4 punti in quell'ora
- **THEN** le quote dei messaggi e delle altre chiamate dell'ora sommano a 4

#### Scenario: Una sola locale
- **GIVEN** l'interfaccia in italiano
- **WHEN** la riga mostra durata, token e velocità
- **THEN** ogni decimale usa il separatore della locale dell'interfaccia

#### Scenario: Velocità in tok/s
- **GIVEN** l'ultimo turno di una sessione con una velocità in tok/s
- **WHEN** si legge il title della voce
- **THEN** dice che è la risposta prodotta divisa per il tempo di generazione
- **AND** la voce è verde solo se i token vengono dall'usage del provider
