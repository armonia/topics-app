### Requirement: LIVETERM-05 — Terminal.app si interroga solo quando serve

Ogni `osascript` costa a WindowServer una porta Mach che torna solo uscendo dalla sessione. Il server
SHALL leggere prima `ps`: con Terminal chiuso NON SHALL lanciare `osascript`; con gli stessi tty
aperti SHALL servire la lista già letta, e rileggerla solo se i tty cambiano o dopo 10 minuti (i titoli).

#### Scenario: dieci letture senza cambiamenti

- **GIVEN** Terminal aperto con una tab
- **WHEN** l'elenco viene letto ogni minuto per dieci minuti
- **THEN** `osascript` parte una volta sola, e zero se Terminal è chiuso
