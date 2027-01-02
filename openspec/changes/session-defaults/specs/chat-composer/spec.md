## ADDED Requirements

### Requirement: SPROF-01 - La pillola del composer nomina il modello e solo ciò che si discosta

Il composer SHALL mostrare modello, effort e Fast in un solo controllo, la pillola del profilo. Finché la chat segue il profilo predefinito (profilo risolto, poi default del motore) la pillola SHALL mostrare solo il nome del modello in uso. Effort e Fast SHALL comparire sulla pillola solo quando la chat se ne discosta, Fast col moltiplicatore di costo.

#### Scenario: chat che segue il default
- **GIVEN** una chat senza effort proprio e con Fast uguale al default
- **WHEN** il composer si disegna
- **THEN** la pillola dice solo «Opus 5.5»

#### Scenario: effort proprio
- **GIVEN** una chat con effort `low` e default `xhigh`
- **WHEN** il composer si disegna
- **THEN** la pillola dice «Opus 5.5» e accanto `LOW`

### Requirement: SPROF-02 - Un pannello, quattro sezioni allo stesso livello

Un clic sulla pillola, `/model`, `/effort` e ⌘⇧M SHALL aprire lo stesso pannello, con sfondo opaco (alpha 1), e dentro quattro sezioni senza livelli annidati: modelli (spunta sul modello in uso, i vecchi sotto «Altri modelli» chiuso, tranne quello in uso che resta in vista), effort a pulsanti affiancati (il default torna a seguire il profilo), Fast con il suo costo, «Delega a» col modello dei sotto-agenti del progetto. «Esegui in Topics» SHALL stare in fondo al pannello.

#### Scenario: la spunta va sul modello che risponde
- **GIVEN** una chat che segue il default, che è Opus 5.5
- **WHEN** la persona apre il pannello
- **THEN** la sola spunta è sulla riga di Opus 5.5, non su «Automatico»

#### Scenario: il default è un modello vecchio
- **GIVEN** una chat che segue il default, che è Sonnet 4.6, con Sonnet 5.5 disponibile
- **WHEN** la persona apre il pannello
- **THEN** la riga di Sonnet 4.6 è in vista con la spunta, non sotto «Altri modelli»

#### Scenario: poco spazio, le sezioni del profilo si ripiegano
- **GIVEN** una pillola a metà schermo, con meno di 560 px sul lato più ampio
- **WHEN** la persona apre il pannello con un clic
- **THEN** i modelli tengono l'altezza e le altre sezioni stanno sotto una riga sola, che si apre sul posto

#### Scenario: un comando che nomina una sezione la trova aperta
- **GIVEN** la stessa pillola con poco spazio
- **WHEN** la persona scrive `/effort` o `/fast`
- **THEN** il pannello si apre con le sezioni del profilo già aperte e il focus sul controllo nominato

### Requirement: SPROF-03 - La ricerca dei modelli parte dall'inizio di una parola

Una parola cercata nel selettore dei modelli SHALL trovare una riga solo se comincia una parola del suo testo (nome, id, azienda, motore): una lettera in mezzo a una parola non basta.

#### Scenario: «Rop» non è «Anthropic»
- **WHEN** la persona scrive «Rop» nella ricerca
- **THEN** la lista è vuota, non tutta la sezione Anthropic

### Requirement: SPROF-04 - Nessun controllo esce dalla riga del composer

A 360, 768 e 1440 px la riga dei controlli del composer SHALL tenere ogni controllo dentro i suoi bordi senza scorrimento orizzontale: la pillola è il solo elemento elastico e tronca il nome del modello.

#### Scenario: colonna stretta
- **GIVEN** una pane larga 360 px
- **WHEN** il composer si disegna
- **THEN** ogni controllo della riga sta dentro la riga e la pillola tronca il nome
