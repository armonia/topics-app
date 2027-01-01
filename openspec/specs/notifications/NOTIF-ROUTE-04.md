### Requirement: NOTIF-ROUTE-04 — Canale e suono di ogni tipo si scelgono dalle Impostazioni

La pagina «Notifiche» SHALL avere una riga per ognuno dei cinque tipi, con il nome che usa la
campanella: Computer acceso o spento, Telefono acceso o spento e il nome del suono scelto.
Premere la riga SHALL scegliere il tipo di cui, sotto, si sceglie il suono.
Ogni riga SHALL avere la sua icona e, dove c'è spazio, una frase che dice che cosa la accende.

Sopra le righe la pagina SHALL disegnare l'avviso del tipo scelto com'è sul computer, sul
telefono e nella campanella, con un esempio e mai un avviso vero, e SHALL dire dove non arriva.
Un interruttore solo SHALL spegnerli tutti tenendo le scelte.

Il blocco «Suono per «<tipo>»» SHALL offrire una scheda per ognuno dei nove suoni generati
(Lume, Goccia, Legno, Carillon, Corda, Soffio, Faro, Passi, Classico) e una per «Nessuno», con
la forma d'onda del suono vero, il nome, una descrizione breve e la scelta segnata. I nove
SHALL essere generati nel client, avere il picco sotto 0,7 e la stessa sonorità entro 1 dB. La
scelta SHALL essere salvata sul server e ritrovata dopo un ricarico. Chi aveva scelto «In
salita» SHALL ritrovare «Carillon», chi aveva scelto «Grave» SHALL ritrovare «Faro».

Un suono SHALL partire solo premendo la sua scheda: mai al passaggio del mouse, mai spostandosi
con le frecce, mai da solo. Premerne un'altra SHALL fermare quello che sta suonando.

#### Scenario: un suono scelto resta
- **GIVEN** la pagina «Notifiche»
- **WHEN** scelgo «Faro» per «Finite» e ricarico
- **THEN** la riga di «Finite» SHALL mostrare ancora «Faro» e la sua scheda SHALL essere segnata

#### Scenario: niente suona da solo
- **WHEN** apro la pagina, passo il mouse su ogni scheda e cambio tipo
- **THEN** non SHALL partire nessun suono
- **AND** premendo una scheda SHALL partire il suo, una volta
