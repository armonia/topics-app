### Requirement: HOLD-31 — Un elenco, un numero

`GET /api/needs-you` SHALL rispondere l'elenco di ciò che aspetta una persona, su tutte le board, una riga per cosa, e ogni numero (Dock, tray, PWA, campanella) SHALL contare quelle righe quando `dockCount` è `needs-you`. Con il default `lit` ogni numero SHALL contare ciò che conta la campanella (HUBBR-06): le card della persona, una volta sola qualunque cosa chiedano, le chat che chiedono e le voci non più vecchie di 7 giorni. Di chi è una card lo SHALL dire il giudizio della casella Board, che ogni riga di card porta in `yours`: server e app lo danno sugli stessi casi d'esempio (`shared/person-wait.cases.json`). Il numero sull'icona del telefono SHALL venire da questo elenco. Una domanda SHALL essere una riga: una card con due domande vale 2, e la sua approvazione non si aggiunge.

#### Scenario: una cosa in due posti è una riga
- **GIVEN** una voce del registro che nomina una card aperta che aspetta una persona
- **WHEN** si legge `/api/needs-you`
- **THEN** compare una riga sola per quella card

#### Scenario: la card si chiude, la voce si chiude
- **GIVEN** una voce legata a una card
- **WHEN** la card va in done
- **THEN** la voce non è più nell'elenco

#### Scenario: due domande, due righe
- **GIVEN** una card al lavoro il cui agente ha fatto due domande e una card consegnata da approvare
- **WHEN** si leggono `/api/needs-you`, la campanella, la bacheca e il numero sull'icona del telefono
- **THEN** ognuno dice 3

#### Scenario: il telefono conta le card della Board
- **GIVEN** card che aspettano, fra cui una domanda senza classe, una nota d'attesa senza «?» e un ordine di unione
- **WHEN** si leggono la casella Board e il numero sull'icona del telefono, senza altro che aspetti
- **THEN** dicono la stessa cifra, che conta la domanda senza classe e non le altre due
