# Le ricorrenze d'agente sono card

## Deciso dalla regia (card c8e03ef1)
Card ricorrenti per gli agenti, script a parte. Vincolo: una ricorrenza che produce solo un resoconto si chiude da sola e non entra in review; in review va solo quando l'agente ha una domanda o una decisione per una persona, così «Ti aspetta» non si riempie. I job esistenti si convertono solo con la board di destinazione confermata, conservando prompt, modello, destinatari e storico.

## Perché
Oggi un lavoro a orario ha tre azioni (`card`, `command`, `agent`). L'azione `agent` apre un turno in una chat fuori dalla board: niente thread della card, niente consegna, niente consumo sulla card, e chi coordina non sa se quel lavoro è una card, un comando o un'automazione. Il workflow della board (colonne e regole) non lo vede.

## Cosa cambia
1. **Una ricorrenza d'agente fa nascere una card** (azione `card` con `prompt`): il prompt è la descrizione della card, il modello quello della card, e la card segue il workflow della sua board come ogni altra.
2. **Un resoconto si chiude da solo**: una card nata da una ricorrenza d'agente che va in review senza una domanda per una persona e senza codice consegnato si chiude `done` dal sistema, con il riassunto come prova nel thread.
3. **Gli script restano a parte**: l'azione `command` non cambia.

## Superato il 28/12
Le automazioni restano a parte, in un pannello unico (change `automazioni-pannello-unico`): la conversione dei job in card è stata tolta. Restano la card da ricorrenza con prompt (SCHED-10), il resoconto che si chiude da solo (SCHED-11) e la card nell'area dell'agente (SCHED-14), per le ricorrenze che esistono.
