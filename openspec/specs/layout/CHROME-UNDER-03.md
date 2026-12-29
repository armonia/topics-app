### Requirement: CHROME-UNDER-03 — Una pagina non ha una seconda testata sotto la barra

Con le tab di lato il nome della pagina è già nel titolo: la pagina NON SHALL scriverlo una
seconda volta né tenere una riga ferma sua sotto la barra. I comandi che valgono per tutta
la pagina (nei Consumi da quando sono fermi i numeri, e «Riprova») SHALL stare sulla riga del
titolo, a destra. Il periodo sta con l'elenco che cambia (`USAGE-40`). Dove quella riga non c'è (tab in alto, telefono) o è sotto i 520 px,
SHALL essere la prima riga della pagina e scorrere con lei.

#### Scenario: i Consumi
- **GIVEN** i Consumi a 1440 e a 900 px
- **THEN** nome e stato dei numeri stanno su una riga, e il nome è scritto una volta
- **WHEN** la pagina scorre
- **THEN** niente di suo resta fermo sopra il testo

#### Scenario: sul telefono
- **GIVEN** i Consumi a 375 px
- **THEN** lo stato dei numeri è la prima riga della pagina, e scorre con lei
