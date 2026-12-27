### Requirement: ASK-15 -- Archiviare una chat che aspetta chiude il turno, non la domanda

Quando una chat viene archiviata con una domanda aperta, il turno fermo su quella
domanda SHALL essere fermato, in modo che il suo processo finisca e l'host del
pool, se resta vuoto, esca dopo il suo tempo di inattivita'. Questo SHALL valere
per ogni strada che archivia, anche quelle della macchina. La domanda NON SHALL
essere annullata e nessuno SHALL rispondere al posto della persona: la riga resta
`waiting_for_input` con `askerGone` (ASK-11), anche se il turno fermato consegna
ancora l'errore della propria chiamata. Sul thread della card il blocco SHALL
restare, e una risposta li' SHALL valere come commento ordinario invece di finire
nel rendez-vous di un turno chiuso. Una chat senza domande SHALL archiviarsi
come prima.

#### Scenario: la chat di revisione archiviata con la domanda superata
- **GIVEN** un turno nativo in un host del pool fermo su `ask_user_question`
- **WHEN** la chat viene archiviata
- **THEN** il turno SHALL finire, il modello NON SHALL essere richiamato e l'host SHALL uscire entro il suo tempo di inattivita'

#### Scenario: la domanda ancora valida
- **GIVEN** la stessa chat archiviata
- **WHEN** la persona risponde dal pannello
- **THEN** la risposta SHALL partire come messaggio successivo

#### Scenario: l'archiviazione in blocco e il tentativo scartato
- **GIVEN** la stessa domanda aperta in una chat di un progetto, o di un tentativo perdente
- **WHEN** il progetto viene archiviato in blocco, o il tentativo viene scartato
- **THEN** il turno SHALL finire e la domanda SHALL restare come nell'archiviazione singola
