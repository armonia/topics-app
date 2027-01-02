### Requirement: CLI-02 — Un processo porta il nome del suo programma, anche dentro Application Support

L'elenco dei processi (`topics psj`) e il controllo del Mac (`topics mac-health`)
SHALL leggere l'eseguibile fino al primo spazio, e per un programma dentro
`Library/Application Support/` fino al primo spazio DOPO quella cartella, che ne ha
uno nel nome. Gli argomenti SHALL cominciare da lì.

#### Scenario: programma in Application Support
- **GIVEN** un processo avviato come `/Users/u/Library/Application Support/jarvis-channels/jarvis-channels run`
- **THEN** il suo nome SHALL essere `jarvis-channels`, non `Application`

#### Scenario: Application Support fra gli argomenti
- **GIVEN** un processo `/usr/local/bin/redis-server --dir /Users/u/Library/Application Support/redis`
- **THEN** il suo nome SHALL essere `redis-server`
