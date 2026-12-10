## ADDED Requirements

### Requirement: QG-PR-OVERLAP-01 - Le PR aperte che si sovrappongono si vedono subito
A ogni evento di una PR (apertura, push, pronta, bozza, chiusura) la CI SHALL ricalcolare le sovrapposizioni fra tutte le PR aperte non bozza per area (cartella del componente o della schermata, capability OpenSpec, altrimenti il file, rename compresi; file rumore esclusi; i file registro, come `ci.yml` o le liste dove ognuno aggiunge la sua riga, contano solo se le modifiche si toccano: stesso job, stessa riga o riga accanto a una riscritta; tutto dal file di config del repo) e per id di requisito aggiunto, e SHALL allineare label, commento e status su ogni PR coinvolta. La sola sovrapposizione d'area non blocca; lo stesso id aggiunto da due PR aperte SHALL dare status rosso su entrambe. Le letture SHALL costare, con N PR aperte, ceil(N/25) pagine GraphQL, una query per i testi delle spec e dei registri e una lettura REST per ogni PR non bozza con un rename o una modifica a un file registro.

#### Scenario: Due PR sulla stessa cartella
- **WHEN** una seconda PR viene aperta su un file della stessa cartella componente di una PR aperta
- **THEN** entro un minuto entrambe hanno la label `sovrapposizione` e il commento

#### Scenario: Due PR che aggiungono una riga allo stesso registro
- **WHEN** due PR aggiungono ciascuna una riga in fondo alla stessa lista di `check-deadcode-blindspots.ts`, o step a job diversi di `ci.yml`
- **THEN** quel file non le segnala; due PR sullo stesso job di `ci.yml` invece sì

#### Scenario: Merge della prima
- **WHEN** la PR A viene unita o chiusa
- **THEN** la PR B, che si sovrapponeva solo con A, perde la label

#### Scenario: Id doppio
- **WHEN** due PR aperte aggiungono MOBILE-CHROME-14
- **THEN** lo status `pr-overlap/req-id` è rosso su entrambe

### Requirement: QG-REQ-IDS-01 - Gli id di requisito non collidono
`check:req-ids` SHALL fallire se un id è definito due volte nelle spec o se una change attiva aggiunge un id già esistente o aggiunto da un'altra change.

#### Scenario: Due change con lo stesso id
- **WHEN** due change attive aggiungono MOBILE-CHROME-14
- **THEN** `check:req-ids` esce 1 e nomina entrambe
