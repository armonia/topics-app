### Requirement: NOTIF-ROUTE-02 — Ogni persona sceglie per tipo il canale e il suono, e tocca solo i propri

Per ogni tipo una persona SHALL poter accendere o spegnere il Mac e il telefono, e scegliere
suono, volume, ripetizioni e ore di silenzio. Le ore di silenzio SHALL fermare il suono e non
l'avviso. Un computer iscritto alle spinte SHALL seguire il canale Mac, ogni altro dispositivo
il telefono; un dispositivo sconosciuto SHALL valere telefono.

La persona SHALL venire dall'identità della richiesta, mai dal percorso o dal corpo. Un ospite
senza persona SHALL avere una chiave sua, mai quella del proprietario. Le finestre di una
persona SHALL ricevere solo le proprie scelte. L'elenco dei dispositivi iscritti e i loro
interruttori SHALL mostrare e toccare solo quelli della persona che chiede.

#### Scenario: «Finite» spente sul telefono
- **GIVEN** una persona che ha spento il telefono per «finite»
- **WHEN** una chat finisce
- **THEN** il suo telefono SHALL tacere, il suo Mac e i dispositivi degli altri SHALL ricevere
- **AND** la riga in campanella SHALL esserci

#### Scenario: un valore sbagliato
- **WHEN** arriva un volume di 101 o un suono che non esiste
- **THEN** la risposta SHALL essere 400 e niente SHALL essere scritto
