### Requirement: SETPAGE-09 — Profilo e piano si vede e si cambia sulla pagina

La sezione «Profilo e piano» SHALL mostrare sulla pagina: chi sei, col bottone che apre il
Profilo e, dove esistono gli account, l'accesso con email e codice o l'uscita con conferma
(USERMENU-05); i due piani
uno accanto all'altro col tuo segnato, la sua scadenza quando è vicina, il passaggio a Team quando
si può comprare, il campo della
licenza e il togliere con conferma; le richieste di amicizia con Rifiuta e Accetta, gli amici
con chi è qui adesso, seguiti e follower col loro numero; una riga per organizzazione con
quante persone e quante qui adesso; i cinque interruttori della privacy con l'anteprima di
cosa vedono gli altri; la pagina pubblica e la presenza su Discord col loro stato e gesto.
Una lettura fallita SHALL dirlo con «Riprova» e NON SHALL mostrarsi come un elenco vuoto.

#### Scenario: Entrare e uscire
- **GIVEN** un'installazione col servizio degli account e nessuno collegato
- **WHEN** scrivo la mia email, poi il codice ricevuto
- **THEN** la card dice con quale email sono collegato e c'è «Scollega»

#### Scenario: Accettare un'amicizia
- **GIVEN** una richiesta di «Anna Prova»
- **WHEN** premo «Accetta»
- **THEN** la richiesta sparisce e lei compare fra gli amici

#### Scenario: Gestire un'organizzazione
- **GIVEN** due organizzazioni
- **WHEN** premo «Gestisci» sulla seconda
- **THEN** si apre il Profilo sulla pagina della seconda

#### Scenario: Le organizzazioni non rispondono
- **GIVEN** la lettura delle organizzazioni che fallisce
- **WHEN** apro la sezione
- **THEN** c'è «Riprova», non la frase di chi non ne ha nessuna
