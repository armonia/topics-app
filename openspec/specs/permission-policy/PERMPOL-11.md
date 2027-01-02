### Requirement: PERMPOL-11 - Su Windows un comando da approvare arriva alla persona, come sugli altri sistemi

Su Windows il server SHALL giudicare un comando di `Bash`, `Monitor` o `PowerShell` con la stessa guardia dei turni nativi, che legge i percorsi di Windows, le condivisioni di rete e i percorsi di Git Bash. Ciò che la riga affida a `cmd /c`, a PowerShell o a `wsl`, e un programma scritto con `.exe`, SHALL essere letto come il comando che esegue davvero; codice che non sta sulla riga (da una pipe) SHALL essere rifiutato. Un comando che la guardia lascia passare SHALL seguire la strada degli altri sistemi: consensi salvati, revisore, persona. Una regola fissa NON SHALL rifiutare un comando solo perché il sistema è Windows, e ciò che nessuna regola sa giudicare SHALL essere chiesto, mai lasciato passare in silenzio. `run_command` e i comandi programmati SHALL restare rifiutati finché su Windows non c'è una shell che li avvia.

#### Scenario: un permesso a metà turno
- **GIVEN** una chat su Windows e un agente che chiede di eseguire un comando
- **WHEN** nessun modello lo giudica
- **THEN** la richiesta resta aperta, la chat si accende con «serve te» e si spegne alla risposta

#### Scenario: una cancellazione affidata a un altro programma
- **WHEN** l'agente cancella una cartella intera passando da `cmd`, da PowerShell, da `wsl` o da Git Bash
- **THEN** la regola fissa la rifiuta e nessuno viene interpellato

> Tests: `native/server-native-agent/tests/guard_windows.rs`, `native/server-native-agent/src/guard/review/windows.rs`, `native/server-native-agent/tests/guard_review.rs`, `native/server-app/src/wire/attention/live_tests.rs`
