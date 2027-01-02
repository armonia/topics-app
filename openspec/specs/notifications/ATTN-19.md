### Requirement: ATTN-19 — Una chat al lavoro dice da quanto lavora questo turno, mai da quanto aspettava

Una chat con un'attesa propria (un file, una mail, una PR, una card) resta `working` anche fra un turno e l'altro, quindi
l'ora in cui è entrata nello stato può essere di giorni prima. Il server SHALL dire a parte quando è cominciato il turno
aperto (`turnSince`), e una finestra SHALL contare il tempo di una riga al lavoro da lì; senza turno aperto, dalla fine
dell'ultimo turno. Un turno ripreso dopo un riavvio del server SHALL tenere la sua ora d'inizio, non quella della ripresa.

Sulla riga di chi lavora o aspetta il tempo SHALL dirsi come una durata («da 5 h»), perché lo stesso «5 h» su una riga
ferma vuol dire cinque ore di silenzio. Se l'inizio non è noto SHALL restare l'ultima attività, senza «da».

#### Scenario: riparte una chat che aspettava da due giorni
- **GIVEN** una chat con un'attesa aperta da due giorni
- **WHEN** comincia un turno nuovo
- **THEN** la sua riga dice «ora» e poi «da 2 min», mai «2 g»
- **WHEN** il turno finisce e l'attesa è ancora aperta
- **THEN** la riga conta dalla fine di quel turno

#### Scenario: il server riparte a metà turno
- **GIVEN** un turno aperto da un'ora
- **WHEN** il server riparte e lo riprende
- **THEN** la riga dice ancora «da 1 h»

> Tests: `native/server-attention/src/attention/tests.rs`, `native/server-app/src/wire/attention/live_tests.rs`, `client/src/state/attention.surfaces.test.ts`, `client/src/components/Sidebar/RowEnd.test.tsx`.
