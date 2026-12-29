### Requirement: NOTIF-ROUTE-04 — Canale e suono di ogni tipo si scelgono dalle Impostazioni

La pagina «Notifiche» SHALL avere una riga per ognuno dei cinque tipi, con il nome che usa la
campanella: Computer acceso o spento, Telefono acceso o spento, quale suono (o nessuno) e
«Ascolta». La scelta SHALL essere salvata sul server e ritrovata dopo un ricarico. Nessun
suono SHALL partire da solo: la pagina suona solo quando la persona preme «Ascolta», e con
«Nessun suono» il tasto SHALL essere spento.

#### Scenario: un suono scelto resta
- **GIVEN** la pagina «Notifiche»
- **WHEN** scelgo «Grave» per «Finite» e ricarico
- **THEN** la riga di «Finite» SHALL mostrare ancora «Grave»

#### Scenario: niente suona da solo
- **WHEN** apro la pagina e cambio un suono
- **THEN** non SHALL partire nessun tono
- **AND** premendo «Ascolta» SHALL partire il suono scelto
