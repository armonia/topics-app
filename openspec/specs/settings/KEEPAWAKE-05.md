### Requirement: KEEPAWAKE-05 - Sveglia programmata prima di un job, solo su macOS e senza password

Con l'interruttore acceso (spento di default) su macOS Topics SHALL programmare
una sola sveglia `pmset` due minuti prima del prossimo job che cade fuori dalla
finestra già tenuta sveglia, e SHALL spostarla se il job si sposta. Il comando
SHALL girare solo con `sudo -n` e con un tempo massimo: se il permesso manca
SHALL scriverlo una volta nel log, esporre il motivo e non riprovare finché
l'interruttore non viene spento e riacceso. Fuori da macOS SHALL non fare nulla.

#### Scenario: sudo chiede la password
- **GIVEN** l'interruttore acceso e `sudo -n pmset` rifiutato
- **WHEN** passano due controlli
- **THEN** il comando SHALL essere tentato una volta sola e il motivo SHALL comparire nello stato
