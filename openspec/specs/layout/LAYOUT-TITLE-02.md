### Requirement: LAYOUT-TITLE-02 — Il titolo dice dove sei, e ogni livello si clicca

Prima del nome il titolo SHALL portare i livelli sopra: il progetto, poi la chat
da cui un sotto-agente dipende (tutte, se sono più d'una) o le cartelle di un
file, tutte, così il percorso è detto intero una volta sola. Senza livelli sopra resta il solo nome. Dentro un progetto a un solo
gruppo il titolo SHALL essere la tab della pane davanti, di qualunque tipo, e la
tab del progetto SHALL diventare il livello prima, con il suo menu del tasto
destro e il suo trascinamento.

Il nome di un livello SHALL portare a quel livello; se il livello non è una
pagina (un progetto, una cartella) SHALL mostrare ciò che gli sta accanto. Il
chevron prima di un livello SHALL mostrare ciò che sta accanto a quel livello:
le chat del progetto, i sotto-agenti della stessa chat, i file della cartella,
le pane aperte nel gruppo; quello corrente è segnato. Un livello con un solo
abitante NON SHALL offrire il menu. Il percorso sopra un file aperto SHALL usare
gli stessi pezzi (`Shared/BreadcrumbTrail`), e nel suo menu una cartella si apre
sul posto.

Nella finestra dell'app il percorso lo disegna la pagina, nella riga dei semafori:
il titolo nativo resta «Topics» e nascosto. A colonna chiusa il percorso SHALL
cominciare dopo i semafori e il bottone che la riapre.

#### Scenario: da una chat all'altra dello stesso progetto
- **GIVEN** una chat di un progetto davanti
- **WHEN** clicco il chevron prima del suo nome
- **THEN** vedo le chat del progetto con quella davanti segnata, e sceglierne una la porta davanti

In una cella stretta il nome della chat SHALL essere l'ultimo a cedere. I livelli prima si stringono per primi,
coi puntini, fino a poche lettere; sotto i 320 punti della riga ne resta «‹», che porta alla chat sopra e ne dice il nome
intero al passaggio. Solo dopo si stringe il nome della chat, coi puntini e mai tagliato netto.

#### Scenario: un sotto-agente in una cella di 300 punti
- **GIVEN** la chat di un sotto-agente, con un nome lungo come quello della madre
- **THEN** si leggono almeno dodici lettere del suo nome, e «‹» prima di lui apre la madre

#### Scenario: un sotto-agente
- **GIVEN** la chat di un sotto-agente davanti
- **THEN** il titolo dice la chat madre e poi la sua, e un clic sulla madre la apre
