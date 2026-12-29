### Requirement: SETPAGE-06 — «A questo passo» si calcola da ciò che ogni installazione sa

La previsione SHALL venire dalla quota usata e dall'ora del reset: quanta ne
avanza al reset, oppure quando finisce se finisce prima. Senza una lettura, a
reset passato o con meno di un ventesimo della settimana trascorso NON SHALL
promettere niente.

#### Scenario: Più veloce della settimana
- **GIVEN** l’80% usato a metà settimana
- **WHEN** guardo la riga
- **THEN** dice quando finisce, prima del reset
