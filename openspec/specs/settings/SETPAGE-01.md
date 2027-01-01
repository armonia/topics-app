### Requirement: SETPAGE-01 — Le impostazioni sono una tab, e ogni voce ha un indirizzo

Le impostazioni SHALL aprirsi come tab, con un indice delle pagine e una pagina
alla volta. Ogni voce SHALL avere un indirizzo (`#impostazioni/<pagina>/<voce>`):
aprirlo SHALL portare alla pagina giusta, mettere la voce in vista ed
evidenziarla per circa due secondi, senza animazione con il movimento ridotto.
Un ricarico SHALL riaprire la stessa pagina. Un indirizzo di un'altra pagina
dell'app o malformato NON SHALL spostare questa. Sul telefono l'indice SHALL
essere una schermata, con un tasto per tornarci. Dove c'è posto per tre pagine a
larghezza di lettura, Aspetto, Colonna e Notifiche SHALL stare affiancate.

Sul telefono SHALL esserci un titolo solo, nella riga in alto: il nome della sezione, con una
freccia sola che torna all'indice.

#### Scenario: Un indirizzo porta alla sua voce
- **GIVEN** la tab Impostazioni
- **WHEN** apro `#impostazioni/sidebar/order`
- **THEN** si vede «Colonna e tab», «Ordine» è in vista ed è evidenziata
