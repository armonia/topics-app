### Requirement: PREVIEW-CI-SHOT-01 — L'anteprima di una card UI usa gli scatti e2e della CI

Quando la CI del commit consegnato ha scatti e2e-screens che mostrano la superficie
toccata dal diff, l'anteprima della card SHALL essere uno di quelli. Se non ce n'è
nessuno, la consegna SHALL dirlo invece di lasciare il topic di esempio.

#### Scenario: la card tocca solo Board
- **WHEN** il diff contiene solo `client/src/components/Board/` e la CI ha uno scatto della board
- **THEN** l'anteprima è lo scatto della board, non quello di un'altra superficie

#### Scenario: nessuno scatto pertinente
- **WHEN** nessuno scatto della CI nomina la superficie toccata
- **THEN** l'anteprima non cambia e un commento di sistema lo dichiara

#### Scenario: lo scatto è quello dello spec correlato
- **WHEN** il diff seleziona uno spec e2e e la CI ha scatti di più superfici
- **THEN** l'anteprima è lo scatto che quello spec scrive (1440 per primo), non un nome di componente simile

#### Scenario: il nome della cartella scaricata non conta
- **WHEN** gli scatti si scaricano in una cartella temporanea dal nome casuale, che contiene «1440»
- **THEN** la scelta guarda solo i nomi sotto quella cartella: a pari titolo vince lo scatto largo 1440, non il primo dell'elenco

#### Scenario: l'anteprima dell'agente resta
- **WHEN** la card ha già un'anteprima messa da un agente
- **THEN** gli scatti della CI sono allegati ma non la sostituiscono

#### Scenario: la riconsegna sostituisce lo scatto CI del commit vecchio
- **WHEN** l'anteprima è uno scatto CI di questa card per un commit precedente e la CI nuova ne ha uno pertinente
- **THEN** l'anteprima diventa quello nuovo

#### Scenario: la riconsegna non ha uno scatto pertinente
- **WHEN** l'anteprima è uno scatto CI di un commit precedente e la CI nuova non ne ha uno pertinente
- **THEN** l'anteprima non cambia e un commento di sistema dice che è di un commit precedente
