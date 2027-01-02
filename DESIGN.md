---
version: alpha
name: Topics
description: "App di lavoro di Attilio con gli agenti: chat, board dei task, browser, terminali e tray. Densa, calma, si usa tutto il giorno."
colors:
  primary: "#0066ff"
  primary-hover: "#0052cc"
  primary-ink: "#1447e6"
  background: "hsl(220 5.6% 96%)"
  surface: "#ffffff"
  surface-elevated: "hsl(220 4.9% 98.1%)"
  chrome: "hsl(220 5.6% 93%)"
  border: "hsl(220 4.9% 91.4%)"
  text: "hsl(220 3.5% 10.6%)"
  text-secondary: "hsl(220 2.8% 36.4%)"
  text-muted: "hsl(220 2.8% 42.5%)"
  success: "#10b981"
  warning: "#f59e0b"
  on-primary: "#ffffff"
typography:
  mini:
    fontFamily: system-ui
    fontSize: 11px
    lineHeight: 1.4
  compact:
    fontFamily: system-ui
    fontSize: 12px
    lineHeight: 1.4
  prose:
    fontFamily: system-ui
    fontSize: 13px
    lineHeight: 1.55
  title:
    fontFamily: system-ui
    fontSize: 16px
    fontWeight: 600
    lineHeight: 1.3
  headline:
    fontFamily: system-ui
    fontSize: 20px
    fontWeight: 600
    lineHeight: 1.25
  display:
    fontFamily: system-ui
    fontSize: 24px
    fontWeight: 600
    lineHeight: 1.1
    fontFeature: "\"tnum\""
  mono:
    fontFamily: JetBrains Mono
    fontSize: 12px
    lineHeight: 1.5
rounded:
  xs: 4px
  sm: 6px
  md: 8px
  full: 999px
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 24px
components:
  button-primary:
    backgroundColor: "{colors.primary-ink}"
    textColor: "{colors.on-primary}"
    typography: "{typography.compact}"
    rounded: "{rounded.sm}"
  panel:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.md}"
  row:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text-secondary}"
    typography: "{typography.mini}"
  chrome-bar:
    backgroundColor: "{colors.chrome}"
    textColor: "{colors.text}"
---

# Topics

I valori veri stanno in `client/src/index.css` (`:root` per il chiaro, il blocco scuro subito
sotto), con la scala dei testi commentata riga per riga e `client/src/styles/contrast-tokens.test.ts`
come barra del contrasto. Se questo file e il CSS non coincidono, vince il CSS e questo file si
riallinea. I componenti stanno in `client/src/ui/`, la galleria in `client/src/ui-gallery/`.

## Overview

Uno strumento da tenere aperto tutto il giorno, non una vetrina: denso, sobrio, veloce. Le
superfici sono grigie e neutre, il blu dice «questo si può fare» e niente altro. Chi lo usa deve
capire a colpo d'occhio cosa sta succedendo e perché, senza aprire un log.

## Colors

Grigi neutri leggermente freddi (tinta 220) su tre piani: chrome della finestra, sfondo,
superfici. Un accento solo, il blu; verde e ambra solo per stati (riuscito, attenzione). Un'eccezione:
la risposta consigliata è verde e viene per prima, ovunque si risponda a un agente (card, campanella,
chat), da `lib/recommendedAnswer.ts` (29/12, chat «Design»). La parola «consigliata» accanto sta solo
su ciò che ha consigliato chi chiede: «Approva» è verde come azione della card, «Riprova» è neutro (2/1). Il tema
scuro ha gli stessi ruoli con valori suoi, mai il chiaro invertito.

## Typography

Font di sistema, un solo mono (JetBrains Mono) per codice e terminali. La dimensione di default
dell'interfaccia è 11 px (righe, etichette, menu, chip); 13 px per la prosa dei messaggi. Ogni
dimensione ha un ruolo scritto nel CSS: un valore fuori scala si aggiunge lì, mai a mano.

## Layout

Sidebar, pannelli affiancati e tab; sul telefono una colonna con la barra in basso. Ogni
pannello si apre già al suo primo frame giusto, senza salti.

La tastiera a schermo non copre mai il campo in cui si scrive, su telefono e tablet. Una superficie
che arriva in fondo allo schermo finisce a `bottom: var(--visible-bottom)`, non a 0, e un tetto
d'altezza è una parte di `var(--visible-h)`, non di `dvh`: su iOS `dvh` ignora la tastiera. La misura
è una sola, `client/src/lib/onScreenKeyboard.ts` (`tests/e2e/on-screen-keyboard.spec.ts`).

## Elevation & Depth

Piatta: bordi sottili e piani di grigio. Ombra solo su menu, popover e modali.

## Shapes

Raggio 8 px per pannelli e card, 6 px per bottoni e campi, 4 px per chip piccoli.

Un progetto della barra laterale ha lo stesso raggio chiuso e aperto (8 px): aprirlo non
ne cambia la forma. Lo controllano `tests/unit/project-island-radius.test.ts` e
`tests/e2e/sidebar-project-island.spec.ts`.

Le barre che stanno sopra una lista hanno la forma di una tab e compaiono solo quando qualcosa
ci passa sotto. Così si capisce che le righe scorrono dietro un oggetto, e a riposo non c'è
niente in più da guardare (`tests/e2e/sidebar-one-motion.spec.ts`).

## I tasti che rispondono

Una regola sola per ogni dialogo e ogni domanda, in `client/src/lib/answerKeys.ts`
(requisiti DIALOG-02 e ASK-16). Il tasto è scritto dentro il pulsante che aziona. ⌘ è Ctrl fuori
dal Mac.

| Dove | Invio | ⌘ Invio | Altri tasti |
| --- | --- | --- | --- |
| Conferma che si può annullare | conferma | conferma | Esc annulla |
| Conferma che non si può annullare | niente | conferma | Esc annulla |
| Campo di una riga in un dialogo | risposta principale | risposta principale | Esc annulla |
| Campo di più righe in un dialogo | va a capo | risposta principale | Esc annulla |
| Pulsante raggiunto con Tab | preme quel pulsante | risposta principale | |
| Domanda | sceglie l'evidenziata | sceglie l'evidenziata e invia | frecce spostano, 1-9 scelgono |
| Scelta multipla | niente | invia | Spazio o 1-9 segnano |
| Soldi, pubblico, persone, irreversibile, piano, permesso | niente, e dice «⌘Invio per confermare» | risponde | frecce e 1-9 evidenziano |
| Risposta scritta a mano, campo di una riga | invia, anche per un consenso | invia | Invia compare nel campo, a destra |
| Risposta scritta a mano, campo di più righe | va a capo | invia | |
| Campo della chat con del testo | invia il messaggio | come prima | tutti i tasti sono suoi |
| Campo della chat vuoto, con una domanda | sceglie l'evidenziata | risponde | Freccia giù entra nella domanda |

Non rispondono mai: un tasto tenuto premuto, uno dentro una composizione di testo, un Invio nei
primi 400 ms. Una conferma nuova dichiara `irreversible`; nel dubbio è `true`.

## Components

Righe dense di lista, card della board, chip di stato, tab, tendine, modali, la tray della
barra dei menu.

**Le scelte di ⌘K e della nuova tab** sono una riga sola, alta come una tab (34, 44 col dito):
icona, nome, ciò che la distingue in grigio, e in fondo il tipo, il tempo o la scorciatoia. Icone e
nomi stanno su due assi, gli stessi del campo. Le voci di una parola stanno in tre colonne sulla
stessa riga, senza riquadri. L'unico blu è la riga scelta; cosa fa Invio lo dice la riga in fondo.

**La chat al lavoro.** Fra l'ultimo messaggio e il campo ci sono solo le domande e una riga. La riga
dice che cosa succede o che cosa serve, mai un titolo; il resto (piano, agenti, attese, file) è in un
pannello a destra se la chat è larga almeno 1.120 punti, in un foglio dal basso se è più stretta.
Si apre solo a mano e il testo non si sposta. Una scatola sola: dentro si divide con un filo. Un nome
non si taglia mai, si taglia ciò che gli sta sotto. Il campo è una riga: contesto dentro, il resto nel
«+», il modello in vista solo se non è il solito (CHAT-WORK-01, CHAT-WORK-02, CHAT-FIELD-02).

**Il contorno di ciò che ha il fuoco.** Tre casi, uno per elemento, un colore solo (`--focus`:
`#0066ff` in chiaro, `#4d94ff` in scuro, sempre pieno: al 60% non arrivava a 3:1).

- *L'unico campo della sua superficie* (⌘K, nuova tab, ricerca dentro un menu, messaggio della chat,
  task nuovo): nessun contorno, basta il cursore. Col contrasto forzato del sistema torna la linea.
- *Campo in un modulo o in una barra* (anche la risposta dentro un task): una linea blu sopra il suo
  bordo, più un alone di 3 px al 22%. Uguale con mouse e tastiera, segue il raggio, non sposta niente.
  Scelto da Attilio il 28/12/2026 sulle foto affiancate, contro «solo linea» e «nessun segno». Chi
  taglia l'alone ha torto: si dà aria al contenitore, non si toglie l'alone.
- *Pulsante, riga, tab*: anello di 2 px, solo da tastiera, disegnato dentro la sua forma: così segue
  il raggio e nessun contenitore lo taglia.

La regola è scritta una volta in `client/src/index.css`; nessun componente ne disegna una sua
(`client/src/lib/focusRule.test.ts`). Se la scatola attorno al campo è ciò che si vede come campo,
il contorno lo porta lei (`focus-box`).

**Il numero della campanella.** È uno solo (pannello, Dock, tray, icona web) e conta ciò che aspetta
la persona: le voci di «Prima queste» e «Poi». Chat finite, guasti, quote e sistema non contano.

**La pagina Consumi.** Risponde in fila a tre domande: quanto mi resta e basta fino al rinnovo, chi lo
sta usando (una lista sola, col selettore), sta andando più veloce del solito. Sopra solo ciò che
aspetta la persona, col suo pulsante; il resto è chiuso in «Dettagli tecnici». La frase promette solo
ciò che è stato letto: con letture poche o vecchie dice che non lo sa. L'arancione è per una fine
entro 24 ore, non per ogni account che finisce prima del rinnovo.

## Do's and Don'ts

- Do: ogni funzione ha la sua interfaccia, interruttore più stato (cosa fa adesso e perché).
- Do: ogni numero ha accanto il valore e una frase; lo calcola un posto solo e ogni superficie
  lo legge da lì.
- Do: i nomi visibili (sessioni, card, righe della tray, cron) dicono il lavoro in parole
  semplici.
- Do: ciò che Attilio deve giudicare si vede dentro Topics, nel task, con immagini grandi.
- Don't: id, nomi di file o comandi nei titoli.
- Don't: una funzione che esiste solo come variabile d'ambiente o riga di log.
- Don't: rifare ciò che non è stato segnalato.
- Don't: hover e fondi scritti a mano (`hover:bg-black/5 dark:hover:bg-white/5`) dove c'è il token
  (`hover:bg-app-hover`, `bg-app-inset`); raggi solo dalla scala (`rounded` 8px pannelli,
  `rounded-sm` 6px controlli, `rounded-xs` 4px chip); l'avviso è `amber-500`, cioè `warning`.
  Corretto più volte, l'ultima il 25/11.

## Riferimenti

- Micro-interazioni e componenti: Bruno Delorence (<https://brunodelorence.com/components>).
- Lo studio di 31 concorrenti in `docs/competitors/`, per i flussi.

## Approvato, non toccare

- La barra della tray («perfetta», 23/10): si lavora solo sul menu a tendina se segnalato.
- La scala dei testi e i token del CSS: si aggiungono ruoli, non si spostano valori.
- Il chip di Jarvis sulla card (avatar blu con l'iniziale e il nome, 15/11 «Jarvis resta com'è»):
  ora è il chip del proprietario quando l'agente è Jarvis, stesso aspetto.
- La Board del 20/11 («va bene così»): barra «Il mio lavoro | Tutto» con i chip dei proprietari e il
  menu dei canali, chip proprietario e canale sulla card, slider del dettaglio, viste «Kanban, Lista,
  Chi la segue, Workflow» con icone; etichette e campo di ricerca seguono la larghezza della board.
- La finestra di un progetto con le tab di lato (25/11 «Sì, va bene»): solo il titolo, che al
  passaggio prende il fondo della tab e si trascina nello split; i comandi del progetto a destra
  sulla stessa riga; nessun «+» lì, resta quello sulla riga del progetto nella colonna. Superata il
  23/12 («breadcrumb interattivo top come fa anche tipo vs code») nel solo titolo: dice progetto ›
  chat madre o cartella › nome, e il progetto è il primo pezzo, che si trascina come prima.
- Il titolo come tab vera e le isole del progetto (25/11 «Va bene», #1684): con le tab di lato il
  titolo è la tab in primo piano (icona, menu, X col conto alla rovescia, badge, indirizzo intero
  del browser) e la striscia non torna nemmeno a colonna chiusa; i comandi del progetto restano sul
  titolo con la colonna aperta, badge interi; File, Git e Processi sono tre card arrotondate.
- La vista Tabella della board del 25/11 («Sì, unisci» sulle foto a 375, 768, 1440 e 3440): stato,
  poi progetto con la sua icona (il nome accanto da pannello largo), titolo, chip di chi la segue;
  intestazione e righe in un solo riquadro con l'intestazione su `inset`, hover `app-hover` e anello
  di focus sulle righe.
- La tab del browser nel titolo e la grammatica delle righe (26/11 «Approvato», #1688 e #1695):
  dentro un progetto il browser in primo piano è il titolo, alto una riga e largo quanto la tab
  attiva della striscia (300 il browser, 190 la board; le altre, dal 23/12, quanto il loro nome) con l'indirizzo, e la sua pagina è un'isola
  coi quattro angoli; righe, intestazioni delle isole e piede della colonna alti 34 e senza fondo a
  riposo; ogni tab, anche chiusa, prende il fondo al passaggio.
- La testata della colonna (26/11 «Approvato», #1695): semafori, «Topics» (sparisce intera quando
  non ci sta), interruttore della colonna, campanella, poi cerca e «+»; i quattro tasti a misura di
  tab (34, 44 sotto 768) senza fondo a riposo; l'interruttore del contenuto compare solo a colonna
  chiusa.
- Il passo sui quattro lati, l'uscita in due tempi e la colonna che si chiude (27/11 «Sì,
  approvato», #1723): con le tab di lato la riga in alto è 46 (tab 34 più 6 sopra e sotto), con 6
  fra un tasto e l'altro e dall'ultimo al bordo, nella testata della colonna e nella riga del
  titolo, e i semafori centrati su quella riga; una riga archiviata esce scivolando e sfumando in
  `MOTION.fast` e solo dopo le righe sotto risalgono; chiusa l'ultima isola si chiude la colonna
  del progetto, e riaperta torna su quell'isola com'era. Tab in alto e telefono invariati.
- La prima riga della colonna sul telefono (27/11 «Sì, va bene», #1731): a riposo sta un passo (6)
  sotto la riga compatta del titolo, mai dietro il suo velo; il velo serve solo alle righe che
  scorrono sotto.
- «Finita quando» nella scheda del task (01/12 «Sì, unisci» sulle foto prima e dopo, #2127): la riga
  è la prima dei dettagli, sopra la descrizione e mai ripiegata, si scrive toccandola; in review sta
  anche sopra i bottoni che decidono. Sulle card chiuse o archiviate, se è vuota, non c'è.
- La domanda in chat e il ragionamento grigio (ok il 24/12 sul confronto a 1440, f1f1a0ce); sul telefono
  il fondo dell'elenco sfuma finché ci sono opzioni da scorrere.

## Feedback di Attilio

- 28/12 «vedo ancora la pagina consumi che è completa ma un iper casino da un punto di vista di ux
  ui» → una pagina risponde a poche domande in ordine; i numeri in più non spariscono, stanno un
  tocco più in là. Il disegno è approvato: «Sì, costruiscila così».
- 21/12 «avevamo messo lo strumento per fare domande e poi ne abbiamo messo uno che fa restare le
  domande assieme.. è grave che l'hai fatto invece di aggiornare e fare meglio l'esistente»
  (7843a323) → si migliora il componente che c'è, mai uno nuovo accanto: le domande (aperte e
  bloccanti) stanno in un solo mazzo sopra il composer, card una sull'altra, una sola intera.
- 04/08 «così come tutto, deve avere interfaccia di gestione / abilitazione ad hoc con ottima
  UI/UX» → interruttore più stato, calcolato dallo stesso codice del comportamento.
- 23/10 «se questo è il criterio con cui migliora c'è da preoccuparsi» (rifatta la barra della
  tray che era perfetta) → due liste: segnalato e approvato.
- 24/10 «non è spiegato, non c'è nulla… avevo chiesto che fosse consistente e sensato» → tray e
  hub con gli stessi numeri, colori e frasi, più un valore complessivo.
- 24/10 sui nomi nella tray («auto-2» nell'hub) → i nomi dicono il lavoro.
- 11/11 «non dovresti farla tu ma dovrei vederla da topics» → la consegna è il task di Topics,
  non un prototipo o foto in chat; se Topics non le mostra bene, quello è il primo lavoro.
- 12/11 tray bocciata dopo un «prima/dopo» identico → due immagini uguali vogliono dire che la
  versione nuova non è stata catturata.
- 20/11 «dalla Board devo poter comprendere facilmente ciò che vedo», «tutto questo rumore in
  ogni direzione va sistemato» → ogni card dice di chi è (tu, la board, l'agente per nome, una
  sessione, una programmata) e da quale canale; la Board si apre sul lavoro che segui tu.
- 20/11 «la modalità card non ha senso» → ogni vista ha un nome che dice cosa mostra e un'icona
  chiara («Chi la segue», «Workflow»), mai un nome generico.
- 22/11 «la configurazione non dovrebbe essere direttamente sulla pagina dell'agente» → la pagina
  di un agente mostra cosa fa; la configurazione ha una pagina sua, a sezioni con un indirizzo
  ciascuna, e ciò che viene dal sistema è segnato «ereditato».
- 22/11 «agli agenti nella pagina Agenti non vengono mostrate le icone dei canali, come nel resto
  del design system» → ovunque compare un canale si usa il suo marchio (`CHANNEL_MARKS`), mai il
  nome del canale scritto come testo.
- 22/11 «nel sistema non ci dovrebbe essere nulla di nascosto in termini di UI» → ogni guasto di
  sistema ha una riga in una vista Salute unica, col link a dove si sistema.
- 24/11 «non ha senso che ci sia sia tab sopra che tab sul lato.. si dovrebbe poter scegliere» →
  ogni tab sta in un posto solo, e quale lo sceglie chi usa la app (Vista → Tab: di lato | in
  alto); con la sidebar chiusa tornano in alto, mai in nessun posto.
- 24/11 «tutte le tab sono in realtà fissate di default (toglilo come concetto, semplicemente
  possono riordinarselo, ma quelle aperte invece hanno lo sfondo come quelle pinnate» → le righe
  della colonna stanno nell'ordine dato trascinandole, e una tab aperta ha lo sfondo della
  tessera fissata; una riga chiusa non ce l'ha.
- 24/11 «una volta chiusa poi si spunta "fatto" quindi va chiusa due volte» → un gesto, un
  effetto: il cerchio di una tab aperta la chiude, quello di una chiusa la archivia.
- 24/11 «le fissate non si possono chiudere [...] hanno tutte 3 stati aperto-chiuso-archiviato
  (è disabilitabile anche questo dalle opzioni)» e «tutti i tipologie di tab dovrebbero avere il
  triplo stato» → chat, progetti, terminali, browser e pagine di utilità hanno aperta, chiusa,
  archiviata; le fissate si aprono da sole e non si chiudono. Due interruttori in Vista
  rimettono il comportamento di prima.
- 24/11 «assicurati anche di non perdere comportamenti utili delle tabbar» → senza la barra in
  alto, la riga del titolo porta il foglio della tab con Disposizione e il «+»; righe di
  terminale e browser si trascinano nella griglia come le chat.
  Superata il 28/12 nel solo «+» («dovrebbe esserci solo nella versione con la barra sopra e non a
  lato»): con le tab di lato nessuna riga del titolo lo ha, resta quello in cima alla colonna.
- 24/11 «rivediamo anche completamente da 0 tutto il sistema di split, conservando tutte le
  possibilità di split ma rivedendo completamente la UI UX che era rotta» → un vocabolario su
  ogni superficie e da ogni sorgente (bordo = dividi, centro = apri qui, bordo della superficie
  = riga intera), l'anteprima è l'impronta col nome, una cella divisa dice cosa contiene e chi
  ha il fuoco, tutto si fa anche da menu e da tastiera.
- 25/11 «se premo la chiusura di una tab non sembra succedere nulla e non riesco a distinguere
  i due stati» e «dovrei vedere con sfondo solo le tab effettivamente aperte» → anche dentro un
  progetto (albero o fascia di una fissata) la riga aperta ha lo sfondo e la chiusa no; la fascia
  di una fissata non dipinge un riquadro sotto le sue righe.
- 25/11 «l'accordion sotto agenti non dovrebbe essere una riga sotto la tab ma direttamente la
  tab stessa» → i sotto-agenti si aprono dal chevron della riga che li ha lanciati, senza una
  riga d'intestazione in più.
- 25/11 «stai attento a tab di un progetto, non sembrano avere spaziature corretta» → le righe
  dentro un progetto hanno lo stesso passo e lo stesso rientro, nell'albero e nella fascia.
- 25/11 «c'è ancora la tabbar progetto. va bene solo il titolo e tenere la tab all'hover sul
  titolo, così da sfruttarlo per il dnd dello split» → con le tab di lato la finestra di un
  progetto non ha barra sua: il titolo è la tab (fondo al passaggio, si trascina nello split) e
  i comandi del progetto stanno a destra del titolo. Il «+» lì no («ma il + serve ancora la?»):
  c'è già sulla riga del progetto nella colonna.
- 25/11 «le icone tipo di attivazione sidebar file git etc, dovrebbero restare anche se aperte» →
  i comandi del progetto restano sul titolo anche a colonna aperta, e la colonna non ripete nome e
  chiusura in testa. «le notifiche delle icone sono tagliate» → il badge pende dentro la riga intera.
  «se chiudo la sidebar vedo che spunta ancora la tabbar, ma è o una o l'altra» → con le tab di lato
  la barra in alto non torna mai. «se premo archivia non si vede il progresso», «si perdono tutte le
  funzionalità della tab browser» → il titolo è la tab vera (`PaneTabBar` in variante titolo), non
  una scritta che ne copia una parte, e chiudendo la tab davanti il titolo resta su di lei col conto
  alla rovescia finché non scade (prima saltava subito alla tab dopo e il progresso spariva). «gli accordion della sidebar progetto … singole isole come se
  fosse una loro card» → File, Git e Processi sono card a sé, la colonna non ha più fondo né filo.
- 25/11 «nella tabella il progetto dovrebbe andare prima del titolo e mostrare anche icona..
  così come il resto dovrebbe seguire il design system ovunque fatto bene.. e parecchie volte
  che nn segui i design system» → nella tabella della board il progetto (icona, poi nome dove
  c'è posto) viene prima del titolo, come nella riga di gruppo; ogni colore, raggio, hover e
  focus della tabella viene dai token, niente valori a mano.
- 25/11 «le tab non hanno lo stesso design system, all'hover lo sfondo non dovrebbe apparire per
  tutte?», «la tab messa nella topbar dovrebbe essere più grande, ora è piccolissima», «il tasto
  per aprire e chiudere dovrebbe essere prima dell'icona delle notifiche», «tutti i tasti delle
  notifiche e della sidebar [devono] avere il comportamento e dimensioni e colori delle tab» →
  ogni tab prende lo stesso fondo al passaggio, anche chiusa (a riposo resta senza); la tab del
  titolo ha la misura di una tab della colonna; l'interruttore della colonna sta prima della
  campanella; campanella, cerca, nuova e interruttore sono tasti a misura di tab: niente fondo a
  riposo, il fondo delle tab al passaggio, quello di una tab aperta mentre il loro pannello è
  aperto.
- 26/11 «vedo che il sistema di tab non segue bene la spaziatura: le icone tipo sidebar ricerca
  aggiunta della sidebar superiorre, ma anche la tab del progetto aperta, non hanno spaziature fra
  di loro e ai lati coerenti su tutti e 4 i lati» → con le tab di lato la riga in alto è una tab e
  un passo sopra e sotto (34 + 6 + 6 = 46), testata della colonna e riga del titolo uguali: 6 sopra,
  sotto, fra un tasto e l'altro e dall'ultimo al bordo; i comandi del progetto, quelli della cella,
  il «+» e la parola «Topics» sono alti quanto una tab; i semafori si centrano sulla riga che hanno
  sotto. Con le tab in alto la riga resta quella della striscia, 40.
- 26/11 «quando sto archiviando una tab non c'è nessuna animazione ancora» → archiviare una riga
  si vede come chiuderla: lo stesso conto alla rovescia (anche per terminali, browser, pagine e
  progetti chiusi, col cerchio che resta acceso), poi la riga esce scivolando verso il bordo e
  sfumando, e solo dopo quelle sotto risalgono (in due tempi, come una lista nativa: insieme, i
  due nomi si sovrapponevano per qualche fotogramma); ferma con il movimento ridotto.
- 26/11 «se si chiudono tutti i menu a tendina della sidebar progetto, si può chiudere anche la
  sidebar progetto» → chiusa l'ultima isola aperta (File, Git, Processi; Git conta solo quando ha
  qualcosa da mostrare) si chiude anche la colonna del progetto; riaprendola torna l'isola chiusa
  per ultima, con lo stesso scorrimento e ciò che c'era dentro.
- 01/12 «valuta però se puoi fare di meglio» (sulla condizione di fine della scheda del task) → si
  prova con un testo lungo quanto quelli veri: sotto la descrizione la riga non si vedeva, quindi
  sta per prima. Si chiama «Finita quando», perché «barra» nella board sono già i controlli
  automatici. Esc in un campo annulla quel campo e non chiude la scheda.
- 10/12 «se una tab è chiusa ma ancora visibile, sia archiviabile soltanto facendo tasto destro
  [...] oppure venga mostrata l'icona di archiviazione e non il pallino (che invece serve a dire
  che è fatta e che quindi si può soltanto chiudere la tab, ma non archiviarla), e mettere invece
  l'icona di archiviazione se uno tiene premuto Shift» → una riga chiusa non ha comandi in coda:
  si archivia dal tasto destro, o dal glifo d'archivio che compare solo con Shift premuto. Il
  cerchio resta solo per chiudere una tab aperta e per l'annulla del conto alla rovescia. Supera
  il «sempre pallino» del 09/08 per le righe chiuse.
- 10/12 «anche agenti automazioni e board sono delle tab, e ora sono sempre attive e non
  chiudibili ancora, e il loro tasto destro non mostra nulla. mentre il tasto destro dovrebbe
  essere sempre gestito bene in tutta l'app» → Automazioni, Agenti, Board e Sistema sono righe-
  porta (`DoorRow`): selezionate solo in primo piano, sfondo d'aperta quando aperte, cerchio che
  chiude, menu col tasto destro (Apri/Chiudi, Fissa per la Board). Ogni oggetto che si apre ha
  un menu col tasto destro; ciò che manca nel resto dell'app è sulla card 7f4cb1af.
- 18/12 «sarebbe carino avere sulla barra del profilo utente gli FPS live con la history anche per
  capire se topics sta laggando [...] mostrare nella barra utente bene anche che cos'è la %
  indicata e il numero poi indicato dopo, penso dovremmo sviluppare in maniera adeguata il sistema
  di icone. anche il pallino giallo non si capisce. inoltre dovremmo unire il tasto sistema
  direttamente nel drop down dell'utente, non tenerlo come tasto a parte, riorganizzando al meglio
  il menù» → nel piede ogni numero è icona più valore con una frase che dice di chi è (Topics o il
  Mac), la fluidità ha il suo storico, e Sistema è una voce del menu utente col conto dei problemi
  che resta visibile sulla card. Per Sistema supera la riga-porta nel piede del 10/12.
- 22/12 «vedi ancora il banner "il telefono non ha approvato in tempo la chiave di firma", non un
  codice.. messo anche male nella finestra app.. tremendo» → nessun avviso è una striscia in cima
  alla finestra: sta in fondo alla barra laterale, dove stanno gli avvisi di aggiornamento, e si
  chiude con la X. All'avvio non si chiede niente a nessuno: una conferma dal telefono parte solo da
  un gesto, in un dialogo che dice cosa fare e, scaduto, si chiude e non torna.
- 22/12 «non mi sembra fatta così bene impaginata e armoniosa, lascia spazi vuoti» (76c69af7) → la
  colonna non riserva spazio a ciò che non c'è: tessere di due righe (glifo e nome, centrati), numeri
  sulla riga del glifo; dentro la card di un progetto le righe vanno da bordo a bordo, impilate alla
  loro altezza, col nome sulla colonna del nome del progetto e «ora» su una sola colonna.
- 22/12 «sembrano progetti» (76c69af7, desktop) → dentro la card di un progetto il riquadro di una chat
  rientra di 4 px ed è più chiaro dell'intestazione, con 4 px fra tutte le righe; nelle tessere numeri e
  cerchio di chiusura stanno a destra del glifo, sulla sua linea di mezzo.
- 23/12 «ci sono tooltip a volte invasivi inutili che si mettono davanti alle scatole. dall'altra parte a
  volte se il testo è trimmato, passando il mouse su potrebbe scorrere tipo per leggerlo (vedi come farlo
  al top)» → un suggerimento compare solo se dice qualcosa che non si legge già, dopo 600 ms (subito sul
  vicino), largo al massimo 280 px, sempre a 4-8 px dal suo elemento, mai sopra, sul lato che copre meno;
  al primo gesto se ne va e non torna finché il puntatore non esce. Un testo tagliato scorre da solo dopo mezzo secondo, a
  40 px al secondo, col bordo sfumato, da qualunque punto della riga; con movimento ridotto o su più righe
  c'è il suggerimento. Mai le due cose insieme. Un `title` che ripete il testo non si scrive. Da macOS: il
  testo intero solo dove è tagliato, e il secondo suggerimento immediato. Da Apple Music e Spotify: lo
  scorrimento lento col bordo sfumato, ma qui solo al passaggio e una volta sola, non a ciclo.
- 23/12 (dalla regia) «Search (Ctrl+K)» e «New (Ctrl+N)» con l'app in italiano → ogni nome che si legge o si sente passa
  dalle traduzioni, anche `title` e `aria-label`; il cancello `check:ui-language` ferma quelli scritti a mano.
- 23/12 «i progetti aperti in sidebar cambiano border radius e non dovrebbero» → un elemento che cambia
  stato (aperto, attivo, al passaggio) tiene la sua forma: raggio, altezza e rientro non cambiano mai.
- 23/12 «sembra che qualcosa si animi e altre scattano quando apro e chiudo» → un gesto è un solo
  movimento: tutto ciò che cambia per quel gesto usa la stessa durata e la stessa curva, o niente si anima.
- 23/12 «mettere board come tastino e non come tab, direttamente sulla tab parent progetto» → la Board di
  un progetto è un tastino coi contatori dentro la riga del progetto, non una riga sotto.
- 23/12 «mi da fastidio la scrollbar che va sopra le card» → una barra di scorrimento vive nel margine
  del contenitore, mai sopra il contenuto, e quando compare non sposta niente.
- 23/12 «la distanza fra tab non mi sembra coerente, figlio-figlio ok e padre-figlio diversa» → un solo
  passo verticale fra righe vicine, a ogni livello.
- 23/12 «viene tagliato il bg della parte superiore [...] floating con bg blur squadrato allo scroll, che
  se non è scrollato non si deve neanche notare», «stesso discorso per la bottom bar» → testata e piede
  della colonna galleggiano sul contenuto che ci passa sotto; il fondo c'è solo quando sotto c'è davvero qualcosa. Dal
  30/12 è quasi pieno e finisce netto (CHROME-UNDER-02).
- 24/12 «volevo che sopra e sotto le barre in sidebar siano arrotondate come le tab normali e non "a
  wrap", in modo che l'effetto che vanno sotto abbia ancora più senso, conservando il fatto che non si
  nota se non ci sono cose sotto» → il fondo di testata e piede ha il raggio, i margini laterali e la
  distanza delle tab, presi dagli stessi valori; a riposo non si vede; le righe passano dietro quella
  forma. Supera gli «angoli vivi» del 23/12.
- 23/12 «il menu utente è confusionario: ci sono le notifiche sulla faccia che non si capisce perché sono
  lì [...] vedo codex 100% ma non è importante, c'è già la tray [...] sessioni a lavoro non segue il design
  system. e l'icona del computer non penso sia neanche utile» → un fatto si mostra in un posto solo: le
  notifiche nella campanella, le quote nella tray, e la barra utente porta solo ciò che riguarda l'utente.
- 23/12 «dovremmo mettere nella top bar sidebar anche avanti e indietro» → la navigazione fra tab e
  pagine ha una cronologia, con due tasti nella testata della colonna.
- 23/12 «se faccio aggiorna su una chat vuota mi sposta l'input sotto e poi me lo riposiziona [...]
  dovrebbe essere tutto istantaneo e cachato» → il primo fotogramma dopo un ricarico è già quello
  definitivo; ciò che lo decide si legge dal dispositivo, mai dal server.
- 23/12 «sto facendo un prompt lungo ma lo spazio che mi mostra per leggerlo è molto piccolo» → il campo
  di scrittura cresce col testo fino a circa metà del pannello prima di scorrere.
- 23/12 i riavvii devono essere senza perdite, anche per ciò che si sta scrivendo → ogni campo di testo
  libero tiene una bozza, che dopo un ricarico o un riavvio torna dov'era; si butta solo quando
  l'invio o il salvataggio è confermato. Le eccezioni si dichiarano col motivo.
- 23/12 «una nuova tab faccia fare qualsiasi cosa [...] autocomplete intelligente sul contesto,
  eventualmente se è in dubbio dando più opzioni per l'invio» → un solo campo per tutto; la tab diventa
  del tipo giusto dopo l'invio.
- 24/12 sì di Attilio: nella nuova tab Invio su un testo libero apre una chat, non la ricerca sul web,
  perché qui si scrive quasi sempre a un agente. La ricerca resta nello stesso campo, una riga più sotto.
- 26/12 «non è centrato l'input come era prima [...] aumenta la leggibilità» → la nuova tab sta a metà
  altezza del suo pannello, non in cima; il campo non si sposta mentre si scrive.
- 23/12 «la tab che si vede sulla finestra sia un breadcrumb fatto bene» → il titolo dice dove sei
  (progetto, poi oggetto) e ogni pezzo si clicca.
- 23/12 «se da una finestra clicchi su una tab di un'altra finestra poi metteva in focus quella» → un
  oggetto vive in una finestra sola; chiamarlo da un'altra porta davanti la sua.
- 23/12 «meno confusione, livelli e foglie possibili» → ogni voce ha un posto solo; prima di aggiungerne
  una si cerca quella che c'è.
- 23/12 «i drop down menu a volte escono a larghezze strane [...] rivediamo tutti i dialoghi di sistema
  [...] con fonti uniche» → un menu ha una larghezza presa da una scala sola, uguale a ogni suo livello,
  e non cambia quando arrivano i dati; menu, popover e dialoghi vengono da una primitiva sola.
  Una voce che arriva dopo l'apertura si aggiunge solo in fondo: ciò che è già disegnato non si
  sposta. Una voce che non si può usare non c'è, oppure dice il perché.
  Il fondo di un menu è pieno (`--popover-bg`), anche nell'app traslucida: si legge senza sfocatura.
  Se continua sotto il bordo, le ultime righe sfumano finché non si arriva in fondo.
- 24/12 l'albero dei consumi, approvato sull'immagine («2 e 3 ok») → ogni riga è la somma di ciò che
  contiene; ciò che non si sa è scritto.
- 23/12 «potrebbe far vedere man mano tutti i livelli e non soltanto al click. Manca anche la navigazione
  indietro» → i sottolivelli si aprono al passaggio, di fianco; dove non c'è posto si entra nel livello,
  con «indietro» sempre visibile, Esc e freccia sinistra.
- 23/12 «non mi piace la riga di stato finale dei messaggi [...] mettendoci anche delle icone [...] extra
  all'hover [...] siamo basati sulla percentuale sull'abbonamento e non sui soldi» → a riposo poche cose
  con icona, il resto al passaggio; il consumo di un abbonamento è in % della quota, mai in dollari.
- 23/12 «mostrare sempre bene, sfruttando tutto lo spazio possibile, il titolo del topic [...] la AI deve
  dare un nome adatto [...] doppio clic [...] la finestra per la rinomina è molto brutta» → il titolo usa
  tutto lo spazio che c'è, il nome riassume il lavoro, e si rinomina sul posto, senza finestre.
- 23/12 «scorrere facilmente il messaggio che ho inviato precedente [...] fissato in alto [...] navigarli
  sulla destra col mouse [...] sessioni da migliaia di prompt» → i propri messaggi si raggiungono sempre,
  da mouse e tastiera, senza che la chat perda spazio e con la stessa resa a dieci e a diecimila.
- 23/12 «le domande dovrebbero essere anche mostrate a livello design card come l'indicazione del n
  agenti/card» → le domande di una chat si contano sulla sua riga con la stessa pastiglia di agenti e
  card, per prima perché aspetta chi legge; quella che ferma l'agente ha la campanella ambra del mazzo.
  Progetto e gruppo chiusi dicono la somma; tab, pagina Agenti, fissate e card della Board usano la
  stessa. Il numero di notifica non ripete la domanda che la pastiglia conta già.
- 23/12 «la tray ora ha il dropdown ma ha spazio vuoto a destra mi sa sbagliato» → il menu è largo
  quanto le sue schede: nessuna riga lo allarga, nessun vuoto a destra. Un testo lungo si accorcia coi
  puntini, il riepilogo va a capo, e i numeri finiscono tutti sullo stesso bordo destro.
- 23/12 «mi stai facendo la domanda ma non leggo bene.. [...] vedo solo ragionamento che in realtà avevo
  chiesto no nfosse wrappato tipo tool, ma semplicemente grigio [...] puoi fare ricerca su come fare tutto
  meglio e anche farmi capire meglio le cose» (f1f1a0ce) → il ragionamento è testo grigio senza
  contenitore: niente testata, icona, filetto o altezza massima; a turno finito si piegano solo i comandi.
  Una domanda si capisce da sola, senza rimandi a testo che in chat non c'è; la domanda usa il ruolo
  `title`, le opzioni `body-lg`, le descrizioni `prose` attenuato, e «Altro» è sempre raggiungibile. Sulla
  proposta v2 ha detto «Certo»: «Altro» sta su una riga, nome e casella accanto.
- 24/12 «se è top ux ui ok» (913d0259, card che raccoglie un traguardo del Piano) → si apre nel pannello a destra;
  il sì vale solo se la qualità è alta: si prova nell'app vera coi dati veri, e non si unisce prima che sia stata vista.
- 23/12 «quando si sviluppa qualcosa con audio non devo sentirlo né deve darmi fastidio» (1aa95101)
  → un video o un audio aperto da Topics parte fermo e muto, il play lo preme la persona.
- 27/12 «le tab che hanno un indicatore separato per card e browser, mentre quello kanban ne è un altro ancora.. e poi le
  cose a destra della tab non sono ben allineate verticalmente.. inoltre ora sembrano molto schiacciate sopra i testi» →
  una riga ha una forma sola ovunque: freccia o icona, testo, i conti in pillole tonde, fine riga; tutto ciò che segue il nome
  sta sulla mezzeria della riga, e il nome tiene sempre le sue prime sedici lettere.
- 27/12 «quando faccio hover sui testi scorrevoli ad esempio in tab dovrebbero scorrere insieme, non solo se su uno o
  sull'altro» → nome e seconda riga sono un testo solo: partono insieme, alla stessa velocità, da qualunque punto della riga.
- 27/12 «visivamente io non riesco a capire la differenza fra una tab che è ferma o ha bisogno di me» → uno stato solo per
  riga, sempre alla fine, distinto prima dalla forma che dal colore; l'ambra vuol dire soltanto «ha bisogno di te» e la
  seconda riga dice cosa chiede. La quota del progetto sta solo nel suo menu.
- 28/12 «mi piaceva più prima che colorava la tab, catturava di più l'attenzione comunque.. e anche i contatori con le chip
  stondate» → la riga si colora PER INTERO: ambra chiede, blu è da leggere, rosso è andata male, con ogni testo ad almeno
  4,5:1. Il numero dello stato è una pillola piena, gli altri conti una pillola ciascuno con la sua icona. Un progetto
  aperto resta grigio e tiene solo il numero colorato: il colore lo portano le sue righe. Supera il velo d'ambra e il
  pallino blu del 27/12.
- 31/12 «alcune tab hanno la domanda senza illuminarsi e altre invece sono gialle che hanno bisogno di me.. ci dovrebbe
  distinguere bene anche lo stato in attesa» → un fatto, un segnale: colore, segno e parole vengono da una tabella sola
  (`client/src/lib/rowState.ts`, LAYOUT-51). Chi chiede è ambra anche al lavoro: campanella se è fermo, fumetto se va avanti.
  Chi aspetta altro è neutro, con la clessidra grigia; cosa aspetta lo dicono la chat e la card, non la colonna (1/1). Chi aspetta
  la persona per nome le chiede.
- 1/1 «non c'è bisogno di metterlo anche nelle tab secondo me perché tanto ci sono le icone e le animazioni che lo fanno capire» → nella
  colonna chi aspetta sta su una riga sola, nome e clessidra; cosa aspetta si legge al passaggio sulla clessidra e sopra il campo
  della chat (LAYOUT-51).
- 28/12 «quante card si perdono però? potremmo sfruttare bene tutto lo spazio» → due righe di testo solo a chi chiede, a chi
  ha una novità e a chi è in errore; tutte le altre stanno su una. Che un lavoro è in corso lo dicono i puntini.
- 27/12 «uniformiamo anche su tutta l'app l'uso della freccia accordion [...] i figli ce l'hanno a sx mentre i progetti a
  dx» → ciò che si apre sotto la sua riga ha la freccia per prima, a sinistra (`FoldArrow`); la freccia in giù a destra è
  solo delle tendine. Supera, nel solo posto della freccia, la decisione del progetto con la freccia a destra del nome.
- 27/12 «mac carico potrebbe uscire sopra il tasto utente in basso della sidebar [...] e non restare sopra nascosto, e
  spiegare bene» → gli avvisi di sistema stanno in un posto solo (`SystemNotice`), sopra il tasto utente: uno in vista, il
  più grave, con «+2», e un tocco dice in parole semplici cosa succede, cosa è fermo e quando riparte.
- 27/12 «da mobile non vedo l'input mentre scrivo sulla tastiera, che la tastiera ci va sopra» → il campo in
  uso sta sempre intero sopra la tastiera, su telefono e tablet, in verticale e in orizzontale.
- 27/12 «secondo me non è ancora al top ui ux e ben impaginata, e inoltre ha il bug dell'outline, che
  anche possiamo studiare e valutare sugli input se e come farlo» (⌘K) → una forma sola per ogni
  scelta, su un asse solo, senza riquadri.
- 27/12 «quando mi dice "crea chat con.." nel cmd k e n potrebbe esserci selettore direttamente anche
  lì» → dove una riga dice con chi si apre una chat, lì si cambia, senza passare dalla chat.
- 23/12 «sparisce la tab dalla sidebar», «ho perso la sessione» → una chat aperta non si perde con un
  ricarico: la tab di un sotto-agente si chiude da sola solo se la riga di chi l'ha lanciato si vede
  comunque, senza di lei (TOPIC-LISTED-02).
- 23/12 «con la linea sempre anche nella colonna» → chi lavora ha sul bordo basso la linea del tempo sulla stima; mai sulle righe
  colorate, e l'altezza non cambia (KANBAN-WORK-METER-02).
- 02/01 «mi è comparsa una linea strana sotto le tab tratteggiate che non capisco il senso» → senza stima la linea non c'è:
  a puntini da un capo all'altro non misurava niente.
- 17, 21 e 22/12, i numeri della Board divisi per stato → una pillola sola con al più due numeri: chi aspetta te, chi lavora (LAYOUT-47).
- 31/12 «gli allineamenti comunque non mi piacciono, lo stato loading etc potrebbe essere direttamente a fine del nome.
  [...] dovrebbero essere visibili anche dalla cartella e parent i totali» → il segno dello stato sta un passo dopo il nome,
  mai più in fondo; a destra c'è una linea sola, dove finiscono le pillole o, senza pillole, l'orario; cartelle, progetti e
  chat madri dicono la somma di ciò che contengono, con quante lavorano accanto ai puntini. Supera, nel solo posto dello
  stato, la riga «sempre alla fine» del 27/12 (LAYOUT-46, LAYOUT-47).
- 29/12 «le cartelle aperte dovevano wrappare e si è perso» → una cartella aperta è un riquadro solo attorno a
  tutto ciò che contiene, a ogni livello: la sottocartella ha il suo dentro quello della madre. Chiusa, nessun fondo
  (TOPIC-FOLDER-03).
- 29/12 «vedo le tab che sono diverse in altezza, mi sa che è un bug» → una sola altezza per ogni riga della colonna, 32
  col mouse e 40 col dito: le due righe di testo di chi chiede o ha una novità stanno dentro la stessa (LAYOUT-47).
- 29/12 «mettiamo anche colori autosuggeriti magari dal sistema» → una cartella nuova parte già con un colore, quello che
  le sue vicine usano meno; ambra e rosso, che sono stati, non si propongono mai ma si possono scegliere (TOPIC-FOLDER-03).
- 30/12 «le cartelle aperte potrebbero essere colorate come la cartella / colori progetto» → il riquadro di una cartella
  aperta è velato del suo colore, quello di un progetto aperto fuori dalle cartelle del colore del suo logo; senza colore
  resta grigio. È un velo: scelta, novità e attesa sono colori delle righe e restano i più forti, perciò arancione,
  rosso e rosa velano meno degli altri (TOPIC-FOLDER-03).
- 1/1 «doveva resettare i colori facendolo tipo grigio di default anche se è in cartella» → ogni cartella e ogni progetto è un
  riquadro suo, chiuso e aperto, grigio se la persona non gli ha dato un colore; dentro una cartella colorata riparte da grigio
  e la copre. Anche una cartella nuova nasce grigia. Supera il colore suggerito e «chiusa, nessun fondo» (29/12) e il colore
  preso dal logo (30/12) (TOPIC-FOLDER-04).
- 28/12 «la card della milestone non mi sembra completa come quella di un task» → una milestone aperta dice
  quando è finita, chi ci lavora adesso, le prove delle consegne e cosa è successo, con le stesse due larghezze
  della scheda di un task.
- 29/12 «quando faccio riporta di una finestra non funziona bene, non mi riapre la finestra in maniera animata figa al
  posto» → la finestra staccata va verso la sua scheda nella principale rimpicciolendosi e lì si dissolve mentre la scheda
  appare: `MOTION.slow` con `EASE.spring`, come il pannello di Visualizzazione rapida che torna nell'icona del file. Vale
  anche se la finestra resta aperta con altre schede; la scheda è già davanti sotto il volo; fermo col movimento ridotto (WINDOW-10).
- 29/12 «c'è tipo una avanti indietro e l'ho premuto e non lo vedo più» → le due frecce restano in vista anche a colonna
  chiusa, accanto al tasto che la riapre, a 6 da lui e alte quanto i tasti della sua riga: una finestra staccata, che nasce
  senza colonna, le ha da subito (NAV-TRAIL-02).
- 28/12 «Sì, solo la versione nuova» → di un resoconto che un controllo fa riscrivere si vede solo quello nuovo, al
  posto del vecchio; il vecchio e l'avviso si riaprono dal menu del messaggio. Nel dubbio si vede tutto
  (CHAT-REWRITE-01).
- 30/12 «niente fila in basso dentro la chat» → dentro una chat il telefono non ha la fila in basso: il
  campo prende il suo posto e il numero di chi aspetta sta sul pulsante che apre la colonna (MOBILE-CHROME-17).
- 30/12 «via la sfumatura, ovunque» → niente sfuma sotto una
  testata o sopra un piede: il contenuto passa dietro un fondo pieno che finisce netto (dal 31/12 pieno anche sul computer), arriva fino all'orologio e c'è solo
  mentre qualcosa gli passa dietro. Sfuma solo ciò che dice «c'è altro», di lato o in fondo a un menu (MOBILE-CHROME-15).
- 17/12 «aprire un file prima veniva gestito come tab, dovrebbe essere lo stesso nella sidebar (come i processi)» → un file
  aperto in un progetto, o il registro di un processo, ha la sua riga sotto il progetto come le pagine e i terminali: nome
  della tab, icona del file senza il suo colore, clic che lo porta davanti, cerchio che lo chiude (SIDEBAR-FILE-01).
- 31/12 una pagina web cliccata nella colonna da un dispositivo che non l'aveva mai aperta dava una «Nuova tab» vuota → la
  riga apre dalla stessa fonte da cui è disegnata, su ogni dispositivo; se la pagina non c'è più lo dice in parole, senza
  aprire una tab vuota (SIDEBAR-PAGE-01).
- 31/12 una chat aperta da un link toglieva la tastiera al menu appena aperto, e tornava davanti alle Impostazioni → il campo
  della chat prende il cursore solo se nel frattempo non si è aperto o toccato altro (COMPOSER-FOCUS-01).
- 31/12 «il loader sotto il testo lì non capisco il senso», «lo stato che segue la chat è brutto che abbia lo sfondo, è
  anti design system» → lo stato di una chat si dice in un posto solo, il pannello sopra il campo, sempre in vista: una riga
  per ciò che fa o aspetta («Aspetta 2 agenti», «fino alle 03:00», «Riprende alle 02:55»), una seconda, più quieta, coi
  nomi di chi lavora in sottofondo. Nel testo che si scrive non resta nessun segno, e se non si sa cosa aspetta dice «In
  attesa» (CHAT-WORK-02).
- 31/12 «da desktop vedo ancora che l'input area non ha una sua riga ma è in riga con + e il modello» → il testo ha
  una riga sua a tutta larghezza, sotto «+», modello, contesto e invio, a ogni larghezza: supera il «campo in una riga»
  del 27/12 (CHAT-FIELD-02).
- 31/12 «è brutto vedere "pagine in background" sopra il tasto del profilo.. non so quanto sia utile ed informativo così» →
  un segno sta dove serve: la pagina che un agente usa si dice sulla riga della sua chat, sulla sua card e nel pannello
  sopra il campo, col nome del sito e il clic che la apre (NATDEL-06).
- 31/12, foto dal telefono senza parole: un terzo di schermo vuoto sotto la risposta, «Mac carico» sopra il pannello degli
  agenti, lo Stop acceso a risposta finita da 11 minuti → a turno finito lo spazio si chiude subito sotto la riga dell'ora
  (CHAT-SCROLL-02); sul telefono, dentro una chat, un avviso di sistema è un segno nel pannello (CHAT-WORK-02); Stop c'è solo
  mentre la chat risponde (CHAT-FIELD-02).
- 27/12 «nella kanban dovrei visualizzare quando un task è previsto l'automerge no? tutte le logiche fissate e modificabili
  dovrebbero essere visualizzabili bene con ui ux top», e sul primo disegno «non mi convince il senso e ui ux di aspettano
  tranne..» → nessuna frase di regola in cima alla bacheca: un segno piccolo sulla card che entra da sola, col perché al
  passaggio e il cambio dai tre punti (KANBAN-LANDING-MARK-01).
- 28/12 «dobbiamo mostrare le opzioni già da card… gestire tutto da board velocemente senza aprire task» e «il sistema di
  domande dovrebbe esserci anche sulla board» → una scelta mostra le scelte, anche per una card al lavoro, e sta in alto
  senza scorrere (KANBAN-REVIEW-OPTIONS-01, KANBAN-ASK-WORKING-01).
  Visto sulle tavole il 31/12 (chat «Topics: design dell'app»): il segno è a parole («entra da sola») accanto al progetto,
  un'icona sola col dito non si capisce; verde solo il tasto che chi chiede ha marcato come consigliato; «Altro» sulla riga
  dell'ultima opzione; niente «L'agente aspetta la tua risposta», lo dice già «Tocca a te».
- 31/12 «vedo ancora che sei in attesa», «vedo tua sotto sessione che aspetta me ma sei tu o autonomo» → chi aspetta
  e chi è aspettato lo decide il server, su ogni superficie: una card lasciata alla board non tiene in attesa la sua chat, e
  una chat figlia si accende solo per ciò che può dare la persona, mai per il resoconto a chi l'ha lanciata (CHAT-CLOSE-02, SUBAGENT-21).
