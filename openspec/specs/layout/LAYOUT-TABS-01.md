### Requirement: LAYOUT-TABS-01: Ogni tab è larga quanto il suo nome

Su desktop una tab SHALL essere larga quanto serve al suo nome intero, fra 96 e
320 px (una tab browser almeno 200, una board 190). Quando le tab non ci stanno
SHALL stringersi insieme togliendo spazio prima ai nomi più lunghi: un nome corto
NON SHALL essere tagliato finché uno più lungo può ancora cedere. Fra quelle che
cedono, SHALL perderne di più quella usata meno di recente.
Finché nella barra ci stanno 96 px per tab, cambiare tab NON SHALL cambiare le
larghezze; sotto quella soglia la tab in primo piano tiene i 120 px di
`LAYOUT-42`, per restare leggibile e chiudibile, e quindi un cambio di tab le
muove. Il passaggio del puntatore NON SHALL cambiarne nessuna. Sul telefono
le larghezze restano quelle di `LAYOUT-42`.

#### Scenario: tre nomi di lunghezza diversa
- **GIVEN** tre chat con nomi di lunghezza diversa in una barra larga
- **THEN** le tre tab hanno larghezze diverse e nessun nome che ci starebbe è tagliato

#### Scenario: la barra si riempie
- **GIVEN** più tab di quante ne stiano al loro nome intero
- **THEN** si stringono insieme, e quella usata meno di recente è la più stretta a parità di nome

#### Scenario: un nome corto fra nomi lunghi
- **GIVEN** una barra stretta con nomi corti e lunghi
- **THEN** i lunghi si stringono e i corti restano interi

#### Scenario: il puntatore passa sulle tab
- **WHEN** il puntatore passa su ogni tab
- **THEN** nessuna larghezza cambia
