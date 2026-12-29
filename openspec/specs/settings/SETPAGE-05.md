### Requirement: SETPAGE-05 — Modelli e account sta in una pagina, con e senza l’hub dei consumi

Modelli e account SHALL tenere in una pagina fornitori, chat nuove, limiti, consumi, quota
finita e copie di lavoro. La riga chiusa di un fornitore SHALL confrontare stato,
5 ore, settimana e dove porta il passo; aperta SHALL mostrare account, modelli,
accesso e impostazioni sul posto. La tendina del modello SHALL usare le stesse
barre. Dove l'hub dei consumi non c'è, le finestre del piano SHALL venire dalla
lettura che il server fa per tutti, le sezioni che solo l'hub conosce NON SHALL
comparire vuote e «Quando la quota finisce» SHALL dire cosa succede in quella
installazione. Quote e consumi SHALL essere in percentuale, mai in valuta.

#### Scenario: Un’installazione senza hub
- **GIVEN** un’installazione che non ha mai letto un hub
- **WHEN** apro Impostazioni, Modelli e account
- **THEN** la riga di Claude ha le sue due barre, non c’è nessun errore e nessuna sezione vuota
