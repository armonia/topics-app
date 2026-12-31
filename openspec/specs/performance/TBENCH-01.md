### Requirement: TBENCH-01 - Il giro su Terminal-Bench prova il server di produzione e si ferma da solo sulla quota

`bench/terminal-bench/run-round.sh` SHALL provare gli stessi compiti su una chat, una card e un canale del server Rust e su
Claude Code nudo. Prima di ogni gruppo di prove SHALL leggere la quota e SHALL fermarsi quando il piano supera `QUOTA_MAX`,
quando i punti della settimana usati dalla prima lettura del giro superano `ROUND_QUOTA_MAX`, quando esiste il file di stop, e
quando la quota non si legge. Lo stesso comando SHALL riprendere un giro interrotto dalle prove che mancano, senza azzerare i
punti già usati. Il lavoro di una card consegnata SHALL tornare nella cartella del compito prima della verifica; quello di una
card non consegnata no. Ogni numero del risultato SHALL dire su quante prove si regge, e una prova senza conto dei token SHALL
restare fuori dal conto, mai valere zero.

#### Scenario: il giro finisce i suoi punti
- **GIVEN** un giro con `ROUND_QUOTA_MAX=5` partito al 40% della settimana
- **WHEN** la lettura prima del gruppo seguente dice 45,1%
- **THEN** il gruppo non parte e il comando esce 3

#### Scenario: la settimana si azzera a metà giro
- **THEN** i punti usati prima restano nel conto

#### Scenario: la quota non si legge
- **THEN** nessuna prova parte
