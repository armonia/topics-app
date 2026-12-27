## ADDED Requirements

### Requirement: CHAT-CHANGES-02 — A riposo il riquadro dei file è una riga sola

La striscia dei file cambiati SHALL essere a riposo una riga sola, col conteggio e «Vedi diff» insieme, e
l'intera riga SHALL aprire il pannello. Su uno schermo a tocco la riga è alta 44 px. «Unisci» e «Scarta»
SHALL comparire sotto la riga solo per il ramo di una card.

#### Scenario: Sul telefono
- **GIVEN** una chat senza card che ha scritto un file, a 375 px a tocco
- **WHEN** la striscia è a riposo
- **THEN** si vede una riga alta 44 px con il conteggio e «Vedi diff»
- **AND** un tocco sulla riga apre il pannello

### Requirement: CHAT-NTOOL-10 — Un comando non partito dice quale è, e l'attività non lo contraddice

Una chiamata di shell `pending` senza ancora un comando SHALL dire «sta scrivendo il comando…», non
«in coda», col nome della riga per intero. La riga di attività («Esegue: …») SHALL nominare solo una
chiamata `running`, mai una `pending`.

#### Scenario: Il comando non è ancora arrivato
- **WHEN** il modello ha annunciato la chiamata ma non ne è arrivato il comando
- **THEN** la riga dice «sta scrivendo il comando…» e non c'è «Esegue:»

#### Scenario: Un comando in coda dietro un altro
- **WHEN** la prima shell gira e la seconda aspetta
- **THEN** la seconda riga mostra il suo comando e «in coda», ed «Esegue:» nomina la prima

### Requirement: CHAT-NETERR-01 — Con il server assente parla un avviso solo

Un errore di trasporto della chat (il testo del browser: «Load failed», «Failed to fetch», «NetworkError»)
NON SHALL essere mostrato com'è. Con il server scollegato o in riavvio non compare, né compare la striscia
«Nessuna risposta», e al ritorno se ne va da solo. Con il server collegato SHALL dire in italiano cosa non
è riuscito e offrire «Riprova». Un messaggio non inviato resta in coda e segnalato sulla sua bolla. Una
modifica o una risposta a una domanda mai arrivata al server resta segnalata anche al ritorno, con
«Riprova».

#### Scenario: Durante un riavvio
- **GIVEN** un turno in corso
- **WHEN** il server si riavvia
- **THEN** si vede solo l'avviso di connessione
- **AND** al ritorno non resta nessun errore di rete

#### Scenario: Una modifica inviata durante il riavvio
- **GIVEN** il server si sta riavviando
- **WHEN** la modifica di un messaggio non parte
- **THEN** si vede solo l'avviso di connessione
- **AND** al ritorno si legge che la modifica non è stata inviata, con «Riprova»

#### Scenario: Errore vero a server collegato
- **WHEN** una richiesta della chat cade mentre il server è collegato
- **THEN** si legge cosa non è riuscito, con «Riprova»
