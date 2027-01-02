### Requirement: OSLINK-02 — Sul Mac con l'app accesa, un link aperto dal browser passa all'app

Una pagina `/tab/…`, `/task/<id>` o `/topic/<id>` appena aperta da fuori in un
browser su Mac SHALL chiedere al server di passarla all'app desktop. Il server
SHALL farlo solo se la richiesta viene dalla sua stessa macchina e l'app di
quella macchina è collegata: SHALL portarla in primo piano e aprirvi lo stesso
bersaglio, e la scheda del browser SHALL chiudersi. In ogni altro caso (app
chiusa o assente, telefono, iPad, ricarica, navigazione interna) la pagina NON
SHALL cambiare: resta nel browser.

#### Scenario: app accesa
- **GIVEN** l'app collegata al server di questo Mac
- **WHEN** il browser del Mac apre da un link `/task/<id>`
- **THEN** la card SHALL aprirsi nell'app e la scheda SHALL chiudersi

La pagina NON SHALL chiedere nulla quando è incorniciata, quando sta nel
riquadro browser dell'app o quando la navigazione è partita da una pagina di
Topics, anche con `noreferrer`. Il server SHALL vietare a un'origine estranea di
incorniciare l'app. Una finestra staccata dell'app NON SHALL aprire il link.

#### Scenario: sito estraneo
- **GIVEN** l'app collegata
- **WHEN** una pagina di un'altra origine carica il link in un riquadro nascosto
- **THEN** il riquadro SHALL essere rifiutato e l'app NON SHALL ricevere nulla

#### Scenario: app chiusa
- **GIVEN** nessuna app collegata
- **WHEN** il browser apre la stessa pagina
- **THEN** SHALL caricarsi Topics nel browser

#### Scenario: dalla seconda visita
- **GIVEN** l'app collegata e il service worker di Topics già attivo nel browser
- **WHEN** si apre da fuori un link di Topics, in Safari o in Chrome
- **THEN** SHALL passare all'app come alla prima visita
- **AND** un link aperto da dentro Topics SHALL restare nel browser
