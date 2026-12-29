### Requirement: PERMPOL-10 - La guardia del checkout vivo sta nella riga di comando di ogni sistema

Il comando del hook che impedisce a una sessione dispatchata di muovere un checkout vivo SHALL nominare un file che contiene la guardia, scritto a ogni avvio dispatchato, e SHALL NOT portarne il sorgente: Windows accetta 8.191 caratteri sulla riga di comando, e oltre Claude Code non esegue nessun `Bash`. Se il file non si può scrivere, la sessione SHALL NOT partire senza guardia.

#### Scenario: comando innocuo
- **GIVEN** una sessione dispatchata, su Windows come altrove
- **WHEN** esegue `git status` da `Bash`
- **THEN** il hook esce 0 e il comando parte

#### Scenario: cambio di ramo nel checkout vivo
- **GIVEN** la stessa sessione
- **WHEN** chiede un cambio di ramo nel checkout vivo
- **THEN** il hook esce 2 con la ragione e il ramo resta quello di prima
