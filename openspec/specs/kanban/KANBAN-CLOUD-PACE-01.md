### Requirement: KANBAN-CLOUD-PACE-01 — L'account cloud si sceglie a ogni partenza fra tutti, per margine reale

A ogni sessione cloud nuova il server SHALL scegliere fra tutti gli account aperti (login valido, quota di 5 ore e settimanale disponibile, sotto ritmo), con letture vecchie al più di un minuto. SHALL vincere quello con più margine: la sua parte del ritmo dell'insieme, divisa per le sessioni vive su quell'account più una, partenze in volo comprese; a parità vale la quota rimasta per ora fino al suo rinnovo, e la priorità dell'account vale solo come ultimo spareggio. Il ritmo SHALL essere calcolato sull'insieme degli account utilizzabili: il consumo costante più alto che, con la quota rimasta e i rinnovi alle loro date, non porta mai il totale a zero, spendendo prima ciò che scade prima; la quota che al rinnovo andrebbe persa è in più per l'account che scade. Da quel ritmo, tolto ciò che il Mac e le persone stanno spendendo sugli stessi account (il consumo di ognuno oltre quello delle sue sessioni cloud) e diviso per il consumo misurato di una sessione, esce il numero di sessioni che il cloud accetta adesso: a quel numero una card normale aspetta. Il consumo di una sessione SHALL essere il più basso osservato fra gli account, perché su un account usato anche dal Mac la media lo gonfia; quando nessuna sessione è abbastanza vecchia per misurarlo SHALL valere l'ultimo consumo misurato, salvato su disco e quindi valido anche dopo un riavvio, e solo se non ce n'è mai stato uno vale un valore prudente vicino ai consumi osservati (0,5). Le sessioni cloud finite dentro la finestra in cui si misura il consumo NON SHALL contare come spesa del Mac e delle persone. Quando al ritmo di adesso la quota non si consumerebbe entro i rinnovi, il numero SHALL salire fino alle sessioni vive da più di 30 minuti più quelle che il ritmo non usato paga; senza un consumo campionato non sale. Finché resta quota da spendere il numero NON SHALL scendere sotto 1, e il motivo SHALL dire quanto spendono il Mac e le persone. Il numero scelto da una persona resta un tetto, e il motivo SHALL leggersi con i posti del cloud. Un account sopra ritmo, o che ci andrebbe con le sessioni partite da meno di 30 minuti, NON SHALL ricevere una card normale. Un account di cui non si può giudicare il ritmo (storico fermo, mai campionato, lettura dell'uso rifiutata) è usabile ma viene dopo quelli giudicati: prima quelli con l'uso appena letto, per ultimi quelli illeggibili. Il rinnovo letto col token dell'account SHALL prevalere su quello dedotto dallo storico, per il margine e per il ritmo. Il freno della coda SHALL essere la stessa scelta sugli stessi account, rifiuti del repository e costo per sessione compresi: il cloud si ferma solo se nessun account è utilizzabile, e il motivo SHALL dire il perché di ciascuno e quando il primo si riapre. Una card ad alta priorità o di un cliente passa comunque, per ultimo anche sugli account trattenuti. Se nessun uso è leggibile vale l'ordine della rotazione. Se il margine sparisce fra il freno e l'avvio, la card SHALL restare in attesa col motivo vero, sulla macchina che aveva. Se tutti gli account rifiutano il repository non è un'attesa: l'avvio lo dice e la card va altrove. Una card che il sistema aveva spostato sul cloud torna subito in coda invece di aspettare. Un account con un blocco di pagamento registrato dallo switcher NON SHALL ricevere sessioni né aprire il freno, e il suo rinnovo non conta per gli altri. L'ultimo rinnovo letto SHALL restare finché non è passato. Gli account di piani diversi SHALL contare per la grandezza del loro piano, letta da `rateLimitTier` del login e non dal nome dell'account: la somma è in punti di una settimana 20x (un punto di un 5x vale un quarto), e ogni account resta giudicato nella sua percentuale; un piano sconosciuto pesa come un account intero.

#### Scenario: un piano più piccolo nel totale
- **GIVEN** tre account 20x e uno 5x con la stessa percentuale usata e lo stesso rinnovo
- **THEN** il ritmo dell'insieme SHALL contare il quarto account per un quarto

#### Scenario: sei partenze su tre account
- **GIVEN** tre account con 60, 40 e 20 punti rimasti e lo stesso rinnovo
- **WHEN** partono sei sessioni di fila
- **THEN** SHALL distribuirsi 3, 2 e 1

#### Scenario: un account sopra ritmo e uno sotto
- **GIVEN** il primo account sopra ritmo e il secondo sotto
- **THEN** il freno SHALL lasciar passare la card e la sessione SHALL aprirsi sul secondo

#### Scenario: due partenze insieme sull'ultimo margine
- **GIVEN** un account con margine per una sola sessione nuova
- **WHEN** due partenze sono contemporanee
- **THEN** una sola SHALL andare su quell'account

#### Scenario: quattro account e un rinnovo vicino
- **GIVEN** un account che si rinnova domani e tre che si rinnovano fra una settimana
- **THEN** il ritmo dell'insieme SHALL essere quello che consuma la quota in scadenza, non quattro volte tanto

#### Scenario: il consumo per sessione sale
- **WHEN** ogni sessione brucia di più
- **THEN** il numero di sessioni accettate SHALL scendere, e risalire quando il consumo cala

#### Scenario: un account usato anche dal Mac
- **GIVEN** due account a 0,33 punti l'ora per sessione, un terzo che brucia anche per il Mac, e un ritmo ammesso di 3,1
- **THEN** il cloud SHALL accettare almeno 5 sessioni

#### Scenario: nessuna sessione vecchia dopo un riavvio
- **GIVEN** un consumo per sessione misurato un'ora prima, il server riavviato e nessuna sessione partita da più di 30 minuti
- **THEN** il numero SHALL essere calcolato con quel consumo

#### Scenario: sessioni finite da un'ora
- **GIVEN** sessioni cloud finite da un'ora che hanno consumato nella finestra
- **THEN** quel consumo NON SHALL essere tolto dal ritmo come spesa del Mac

#### Scenario: quota che andrebbe persa
- **GIVEN** sessioni vive e un consumo di adesso sotto il ritmo ammesso
- **THEN** il numero di sessioni accettate SHALL salire sopra quello di prima

#### Scenario: il Mac spende tutto il ritmo
- **WHEN** il consumo fuori dal cloud raggiunge il ritmo ammesso
- **THEN** il numero di sessioni accettate SHALL scendere a 1

#### Scenario: un account si esaurisce
- **WHEN** la sua quota arriva al limite fra una partenza e l'altra
- **THEN** la partenza dopo NON SHALL sceglierlo

#### Scenario: nessuno utilizzabile
- **GIVEN** ogni account sopra ritmo o con una finestra esaurita
- **THEN** la card normale SHALL aspettare, col motivo di ciascuno e l'ora della prima riapertura

#### Scenario: l'account con margine rifiuta il repository
- **GIVEN** un account libero che non raggiunge il repository e l'altro sopra ritmo
- **THEN** la card SHALL aspettare con entrambi i motivi, senza fallire l'avvio e senza perdere la macchina

#### Scenario: abbonamento disdetto
- **GIVEN** un account col blocco di pagamento e più margine di tutti
- **THEN** NON SHALL essere scelto, e con gli altri sopra ritmo la card SHALL aspettare

#### Scenario: storico senza rinnovi
- **GIVEN** letture di storico senza data di rinnovo e il rinnovo letto dall'account
- **THEN** il ritmo SHALL essere giudicato contro il rinnovo letto

> Tests: `server/usage/cloud-pace.test.ts`, `server/providers/claude-cloud/node-pace-rotation.test.ts`, `server/services/task-dispatcher-remote-node-wait.test.ts`.

#### Scenario: a client writes in the chat of an always-on agent
- **GIVEN** an agent whose chats all run in its own home, and a client the hub knows by the id of a channel
- **WHEN** a turn runs in the chat the bridge ties to that channel, or to a thread of it
- **THEN** the margin kept for clients SHALL be in force; a turn in another chat of the same agent SHALL NOT raise it
