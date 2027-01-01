### Requirement: SETPAGE-10 — Aiuto e versione dice cosa gira e a chi chiedere

La sezione «Aiuto e versione» SHALL mostrare la versione che gira, lo stato degli aggiornamenti
col suo unico gesto (controlla, scarica, installa), i fatti della build (quando, codice,
piattaforma, guscio se diverso, codice a schermo indietro), le prime novità della versione con
la finestra di tutte, le scorciatoie più usate con la finestra di tutte, la configurazione
iniziale, il supporto, ricarica e, nell'app desktop, riavvia. Il menu utente e la pagina SHALL
leggere versione e aggiornamento dalla stessa logica. La pagina NON SHALL mostrare comandi per
cose che non esistono (cambiare le scorciatoie, esportare le impostazioni).

#### Scenario: Il codice a schermo è indietro
- **GIVEN** il repo a una versione diversa da quella del bundle
- **WHEN** apro la sezione
- **THEN** la pagina lo dice con tutti e due i numeri

#### Scenario: Tutte le scorciatoie
- **GIVEN** la sezione
- **WHEN** premo «Tutte le scorciatoie»
- **THEN** si apre la finestra delle scorciatoie
