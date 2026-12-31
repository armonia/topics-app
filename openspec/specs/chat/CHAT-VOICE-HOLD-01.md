### Requirement: CHAT-VOICE-HOLD-01 — Tenere premuto il microfono registra, un tocco lascia le mani libere

Il microfono del campo della chat SHALL registrare mentre lo si tiene premuto e, al rilascio, mandare la
nota per la stessa strada di «Ferma». Dito e mouse valgono uguale. Il rilascio entro 350 ms è un tocco:
la registrazione resta a mani libere, con «Ferma» e, accanto, «Annulla». Invio e Spazio sul microfono
SHALL comportarsi come il tocco.

Scorrendo col dito oltre 80 px dal punto premuto la scheda SHALL dire che rilasciando si annulla, e il
rilascio non manda niente. `pointercancel`, l'app in secondo piano e il microfono preso da altri fermano
senza mandare. Se il dito si alza prima che il microfono sia pronto, la registrazione NON SHALL restare
accesa: si ferma e invita a riprovare. Una tenuta con meno di 600 ms di suono dice di tenere premuto
finché si parla. In ogni uscita le tracce del microfono SHALL essere chiuse.

Il gesto NON SHALL aprire selezione di testo, lente o menu del sistema. Durante la registrazione il campo
resta montato sotto la scheda di registrazione, col suo cursore.

#### Scenario: tieni e rilascia
- **GIVEN** una chat col campo vuoto sul telefono
- **WHEN** si tiene premuto il microfono, si parla e si rilascia
- **THEN** parte un messaggio solo

#### Scenario: scorri via
- **WHEN** tenendo premuto si scorre oltre 80 px e si rilascia
- **THEN** non parte nessun messaggio e il microfono è chiuso

#### Scenario: il dito si alza prima del microfono
- **GIVEN** un permesso o un dispositivo lento ad aprirsi
- **WHEN** si tiene premuto e si rilascia prima che il microfono sia pronto
- **THEN** non parte nessun messaggio e, quando il microfono si apre, viene chiuso subito

#### Scenario: il tocco breve
- **WHEN** si tocca il microfono
- **THEN** la registrazione continua con «Ferma» e «Annulla»
- **AND** «Annulla» chiude senza mandare, «Ferma» manda

> Prove: `tests/e2e/phone-composer-voice.spec.ts`, `client/src/components/Chat/voiceGesture.test.ts`.
