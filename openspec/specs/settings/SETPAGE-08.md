### Requirement: SETPAGE-08 — Ogni impostazione è a due clic

Il menu utente SHALL avere UNA riga «Impostazioni», che apre la pagina
«Aspetto», con in coda un segno per ognuna delle altre pagine (Colonna e tab,
Notifiche, Modelli e account). Ogni voce della pagina SHALL essere raggiungibile
in al massimo due clic: la scheda utente, poi la riga o il segno della sua
pagina. La pagina NON SHALL chiudere nessuna scelta dietro una riga da aprire;
Piano, Strumenti degli agenti, Sistema e Spazio su disco sono righe che aprono
la loro vista.

#### Scenario: Ogni voce in due clic
- **GIVEN** l'app aperta
- **WHEN** apro il menu utente e premo la riga Impostazioni o il segno della pagina di una voce
- **THEN** la voce è sulla pagina, senza altri clic
