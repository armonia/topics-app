### Requirement: MENU-05 — Un menu aperto si legge su qualunque sfondo, e dice se continua

Ogni menu, tendina e popover SHALL avere un fondo pieno, dallo stesso token
(`--popover-bg`), anche nella finestra traslucida dell'app desktop: la
leggibilità NON SHALL dipendere dalla sfocatura. Ogni testo attivo SHALL avere
contrasto almeno 4,5 sul peggiore sfondo possibile, in chiaro e in scuro.

Un menu più alto del suo spazio SHALL sfumare le ultime righe finché non è
arrivato in fondo, che scorra il pannello o un elenco al suo interno. Un menu che
sta intero NON SHALL avere sfumatura. Dove il motore non sa legare un'animazione
allo scorrimento NON SHALL esserci né sfumatura né animazione.

#### Scenario: il menu del progetto sopra la colonna, nell'app desktop
- **GIVEN** la finestra traslucida, in chiaro e in scuro
- **WHEN** apro il menu di un progetto
- **THEN** ciò che sta dietro non si vede, e ogni testo ha contrasto almeno 4,5

#### Scenario: voci sotto il bordo
- **GIVEN** un menu più alto della finestra
- **THEN** il bordo basso è sfumato
- **WHEN** scorro fino in fondo
- **THEN** la sfumatura non c'è più e l'ultima voce è intera
