### Requirement: CHAT-FIELD-03 — Sul telefono il testo scritto ha una riga sua

Sotto i 768 px, quando il campo di una chat (chat, canale, progetto) ha il cursore o contiene qualcosa
(testo o allegati), il riquadro SHALL stare su due righe: sopra il testo a tutta larghezza, sotto «+»,
modello, contesto e il posto di microfono, invio e «ferma». Vuoto e senza cursore SHALL stare su una riga.
Il passaggio avviene al tocco del campo, prima della prima lettera, e NON SHALL smontare la textarea né
perdere cursore, selezione o composizione. Un tocco sugli altri controlli del riquadro non toglie il cursore.
Un tocco fuori dal riquadro lo richiude solo a tocco finito: ciò che si è toccato riceve il click.

Con l'ultimo messaggio in fondo, la chat resta in fondo quando il riquadro cresce. Al ricarico con una
bozza il primo fotogramma è già su due righe. Sul telefono col dito, aprire una chat NON SHALL mettere il
cursore nel campo da sé. In una finestra stretta col mouse il cursore arriva da sé, e il primo fotogramma
SHALL avere già le due righe che terrà. Il tetto di altezza è quello di CHAT-FIELD-01. Da 768 px in su le due righe ci sono sempre (CHAT-FIELD-02).

#### Scenario: tocco il campo vuoto
- **GIVEN** una chat a 390 px col campo vuoto, su una riga
- **WHEN** si tocca il campo
- **THEN** il testo sta sopra a tutta larghezza e i controlli sotto
- **AND** scrivendo la prima lettera il campo non si sposta

#### Scenario: bozza al ricarico
- **GIVEN** una bozza non mandata
- **WHEN** si ricarica la pagina
- **THEN** nessun fotogramma mostra il riquadro su una riga

#### Scenario: tablet e computer
- **GIVEN** una chat a 834 o a 1440 px
- **WHEN** il campo ha il cursore e del testo
- **THEN** il testo sta sopra a tutta larghezza e i comandi sotto, come da vuoto

> Prove: `tests/e2e/phone-composer-voice.spec.ts`.
