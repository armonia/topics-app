### Requirement: MENTION-02 — La menzione è un riferimento vero, nel messaggio e per il motore

Il messaggio inviato SHALL mostrare la menzione come etichetta con icona e nome; il clic
SHALL aprire la cosa. L'etichetta SHALL portare il nome che la cosa ha adesso, e dire
quando è archiviata, chiusa o non c'è più. Il motore SHALL ricevere, sotto il messaggio,
tipo, id e nome di ogni cosa citata e come leggerla; la riga salvata SHALL restare quella
scritta. Citare una chat non le scrive. Un comando (`/…`) non riceve la nota. La nota
SHALL essere la stessa nel server Bun e in quello Rust (`shared/mention-cases.json`).

#### Scenario: cito una card
- **WHEN** cito una card e invio
- **THEN** il motore riceve il suo `task_id` e il clic sull'etichetta la apre
