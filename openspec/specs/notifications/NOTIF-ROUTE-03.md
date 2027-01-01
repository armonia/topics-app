### Requirement: NOTIF-ROUTE-03 — «Manda una prova» arriva davvero e dice com'è andata, canale per canale

La prova SHALL uscire dalla stessa strada di un avviso vero, solo sui canali scelti per quel
tipo e solo ai dispositivi di chi la chiede, e SHALL rispondere un esito per Mac, telefono e
suono: `delivered`, `denied`, `no_device`, `failed`, `off`, `quiet`, `do_not_disturb`. L'esito
del telefono SHALL essere quello del servizio di spinta; quello del Mac SHALL darlo la finestra
che disegna il banner, l'unica a conoscere il permesso. Se nessuna finestra risponde entro
4 secondi l'esito SHALL essere `no_device`. Più di 6 prove al minuto per persona SHALL essere
rifiutate con 429 e l'attesa in millisecondi.

La prova e la risposta della finestra SHALL rifiutare con 403 chi non viene dall'interfaccia, e
NON SHALL mai chiedere una firma alla persona.

La prova SHALL poter nominare un canale solo (`mac` o `phone`): all'altro NON SHALL arrivare
niente. La sezione Notifiche SHALL chiederlo sempre, e dire l'esito di quello.

#### Scenario: permesso negato sul Mac
- **GIVEN** una finestra aperta e i banner di Topics negati dal sistema
- **WHEN** la persona manda una prova
- **THEN** l'esito del Mac SHALL essere `denied`, senza cambiare quello del telefono

#### Scenario: canale non scelto
- **GIVEN** il telefono spento per quel tipo
- **THEN** al telefono NON SHALL arrivare niente e l'esito SHALL essere `off`
