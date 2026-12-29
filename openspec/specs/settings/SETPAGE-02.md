### Requirement: SETPAGE-02 — Una voce si trova con ciò che si vuole ottenere

La ricerca SHALL trovare una voce dal nome o da un sinonimo, senza badare ad
accenti e maiuscole, e quando ha trovato un sinonimo SHALL dire quale. Le frecce
SHALL scorrere i risultati, Invio aprire quello scelto, Escape svuotare il
campo. Senza risultati SHALL dirlo e suggerire come cercare. ⌘F dentro la tab
SHALL portare al campo.

#### Scenario: «buio» porta a Tema
- **GIVEN** la tab Impostazioni
- **WHEN** scrivo «buio» e premo Invio
- **THEN** sono in Aspetto e «Tema» è evidenziata
