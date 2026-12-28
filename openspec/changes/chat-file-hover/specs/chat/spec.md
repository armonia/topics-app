## ADDED Requirements

### Requirement: CHAT-USAB-19 — Un file citato in un messaggio ha lo stesso riquadro delle righe degli strumenti

Un percorso di file con la sua cartella, scritto nel testo di un messaggio (nudo, tra apici inversi o come link), SHALL aprire il riquadro di CHAT-USAB-03 con «Apri» e «Vai alla cartella». I percorsi relativi SHALL partire dalla cartella in cui lavora la chat: il suo worktree se ne ha uno pronto, altrimenti il progetto.

I riquadri di file e di comando SHALL aprirsi col puntatore solo dopo una breve attesa, subito col fuoco da tastiera o con un tocco, e tenendo premuto. Di un'immagine SHALL mostrare la miniatura. Di un file che non c'è più SHALL dirlo. Di un file in una cartella protetta (dati di un'altra app, libreria di foto o musica, fuori dai progetti) SHALL NOT mostrare il contenuto.

#### Scenario: Quattro file, quattro esiti
- **GIVEN** un messaggio che cita un testo, un'immagine, un file cancellato e uno in una libreria di foto
- **WHEN** il puntatore resta su ciascuno
- **THEN** compaiono le prime righe, la miniatura, «Il file non c'è più» e «Cartella protetta: il contenuto non si mostra»

#### Scenario: Passare sopra non apre
- **WHEN** il puntatore attraversa un percorso senza fermarsi
- **THEN** nessun riquadro compare

#### Scenario: Tastiera e telefono
- **WHEN** il percorso riceve il fuoco da tastiera, o viene tenuto premuto su un telefono
- **THEN** si apre lo stesso riquadro; Invio porta il fuoco su «Apri» ed Esc lo chiude
