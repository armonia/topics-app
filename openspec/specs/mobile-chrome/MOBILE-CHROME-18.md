### Requirement: MOBILE-CHROME-18 — Un link aperto sul telefono mostra la cosa, non la colonna

Sotto i 768px l'apertura di un link a una tab (`/tab/…`, `/topic/…`, dalla barra
degli indirizzi, da una notifica o da una chat) SHALL chiudere la colonna, così
davanti resta ciò che il link indica: chat, terminale, progetto, file, pagina.
SHALL farlo una volta sola, alla prima apertura: le ripetizioni dell'avvio
(`BootDeepLinkResolver`) NON SHALL chiudere una colonna riaperta a mano. Un link
a qualcosa che non esiste più NON SHALL muovere la colonna.

#### Scenario: colonna rimasta aperta
- **GIVEN** un viewport da telefono con la colonna lasciata aperta, o un dispositivo al primo avvio
- **WHEN** si apre il link di una chat, di un progetto o di un file
- **THEN** la colonna è chiusa e il titolo in alto è quello della cosa

#### Scenario: colonna riaperta a mano
- **GIVEN** un link appena aperto e la colonna riaperta col dito
- **WHEN** arriva dal server un'altra onda di stato
- **THEN** la colonna resta aperta
