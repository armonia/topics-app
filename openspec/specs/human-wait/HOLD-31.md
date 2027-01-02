### Requirement: HOLD-31 — Un elenco, un numero

`GET /api/needs-you` SHALL rispondere l'elenco di ciò che aspetta una persona, su tutte le board, una riga per cosa, e ogni numero (Dock, tray, PWA, campanella) SHALL contare quelle righe quando `dockCount` è `needs-you`. Con il default `lit` ogni numero SHALL contare ciò che conta la campanella (HUBBR-06): le card della persona, una volta sola qualunque cosa chiedano, le chat che chiedono e le voci non più vecchie di 7 giorni. Di chi è una card lo SHALL dire il giudizio della casella Board, che ogni riga di card porta in `yours`: server e app lo danno sugli stessi casi d'esempio (`shared/person-wait.cases.json`). Una card della persona SHALL contare solo se la sua riga dice cosa chiede: la frase breve di chi chiede, oppure una domanda che apre il testo ed è leggibile da sola, che è allora quella mostrata (almeno cinque parole, con il suo oggetto). Altrimenti è «da riscrivere» (`unclear`): in nessun numero, ma in una riga chiusa sua sopra «Non aspettano te», apribile e con le sue risposte; vale anche per ciò che fanno solo le mani della persona. Ci resta al più un giorno, dalla data della domanda o, per quelle fatte prima, da quando questo server ha ricevuto la regola (`unclearUntil`, che nessun riavvio sposta): poi torna nell'elenco e nel numero così com'è, col nome della card. Una domanda di classe `money` o `irreversible` NON SHALL uscirne mai, che la classe stia sulla card, nella domanda fatta a metà lavoro o nella riga che la dice nel thread. Nemmeno una card che aspetta su un commento con un ordine che il server esegue da sé (un piano da approvare, un ordine di unione, i passi che nessuno lavora: KANBAN-REVIEW-OPTIONS-01) SHALL mai essere «da riscrivere». Chi rilegge la card (`get_task`) SHALL trovare il rifiuto del filtro (KANBAN-REVIEW-OPTIONS-01) con come riscriverla; il server NON SHALL inviare niente, e la card SHALL tornare da sola appena la frase è scritta. Una card ferma sul suo tetto SHALL chiedere con le parole della board: il suo nome (accorciato se lungo, mai la domanda), quanti tentativi, le due risposte e l'ultima causa sotto. Il numero sull'icona del telefono SHALL venire da questo elenco. Una domanda SHALL essere una riga: una card con due domande vale 2, e la sua approvazione non si aggiunge.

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

#### Scenario: una domanda che non si capisce nell'elenco
- **GIVEN** una card la cui domanda è «Occupano 6 GB. Le cancello stasera?», senza frase breve
- **WHEN** si guardano «Per te», la casella Board, la campanella e il numero sull'icona del telefono
- **THEN** nessuno la conta, e sotto l'elenco di «Per te» sta nella riga «Da riscrivere», dove si apre e si risponde
- **AND** quando chi chiede scrive la frase breve, o passa un giorno senza che nessuno la scriva, tutti la contano
