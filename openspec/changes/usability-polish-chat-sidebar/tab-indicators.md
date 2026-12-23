# Tab: fonti degli indicatori e piano di caduta delle larghezze

> Residuo della sottocard «tab» (95e14847). Serve a chi costruisce LAYOUT-USAB-02, LAYOUT-USAB-04 e
> LAYOUT-USAB-10: dice **da dove viene ogni numero** che la tab mostra e **in che ordine e a quale
> larghezza cade**. Non cambia i requisiti di `specs/layout/spec.md`; dove li interpreta, lo dice.
> Codice letto su `main` a `718192b`.

## 1. Quali tab portano quali indicatori

| Tipo di tab | Indicatori sul fronte | Perché |
|---|---|---|
| `project` (cartella di un progetto) | git, processi, file, budget | È la tab che rappresenta il progetto: i quattro numeri sono suoi. |
| `kanban` (board di un progetto) | da fare, in lavorazione, in review (LAYOUT-USAB-10) | Sono i numeri della board, non quelli del progetto. |
| `chat` di un topic legato a un progetto | nessuno | Dieci chat dello stesso progetto ripeterebbero dieci volte gli stessi quattro numeri, e ciascuna li pagherebbe in larghezza del titolo. Il progetto li mostra già una volta. |
| `board` generale, `terminal`, `browser`, `file`, altre | nessuno | Non hanno un progetto proprio da riassumere. |

Lo slot (TABSLOT-02) resta com'è su ogni tab: freeze, lavoro, attenzione, comando all'hover. Gli
indicatori stanno **fra il titolo e lo slot**, mai al posto dello slot.

## 2. Fonti

Tutte le fonti qui sotto esistono già e sono store condivisi (un timer per chiave, non uno per
lettore): una tab in più non aggiunge chiamate al server se il progetto ha già un lettore.

### 2.1 Git — «3»

- **Fonte:** `useGitStatus({ projectPath })` (`client/src/hooks/useGitStatus.ts`), store singleton
  per percorso. Dato: `GitStatus.files.length` (`shared/git-status.ts`), i file con una modifica
  rispetto a `HEAD`, tracciati e non.
- **Freschezza:** push WS `git:status` entro ~500 ms da un commit (`server/git-watcher.ts`) quando
  almeno una superficie passa `onMessage`; altrimenti poll 15 s a pagina visibile, 60 s in background.
- **Attenzione, costo:** il primo iscritto accende anche l'**autofetch** ogni 3 minuti
  (`AUTOFETCH_MS`, `retimeFetch`), cioè una connessione al remoto. Una tab di progetto chiusa in
  background non deve accenderlo da sola. Serve un'iscrizione «solo conteggio» che fa partire il poll
  ma non l'autofetch (per esempio un'opzione `{ autofetch: false }` che non incrementa il contatore
  che governa `retimeFetch`).
- **Nascosto quando:** 0 file modificati, cartella non repo (`lastCommit === null` e `files` vuoto),
  nessuna lettura ancora.
- **Tooltip:** «3 file modificati rispetto all'ultimo commit (main)», con il ramo da `GitStatus.branch`.

### 2.2 Processi — «2»

- **Fonte:** `useScripts({ projectPath }).runningCount` (`client/src/hooks/useScripts.ts`), store
  condiviso degli script; conta le righe con `status === 'running'` del progetto.
- **Freschezza:** push WS `scripts:updated`; poll di riserva dello stesso store.
- **Nota:** non passare `ports: true`: le porte servono solo al pannello Processi e accendono un
  lavoro in più sul server.
- **Nascosto quando:** 0 processi vivi.
- **Tooltip:** «2 processi in esecuzione: dev, test:watch» (i nomi degli script, al massimo tre, poi
  «e altri N»).

### 2.3 File aperti — «4»

- **Fonte:** nessuna chiamata al server. Si contano i pane di tipo `file` nello store dei pane
  (`usePaneStore`, `client/src/state/pane/store.ts`) il cui progetto risolto, con la stessa regola di
  `paneConfig.ts` (`pane.diffProjectPath ?? ctx.projectPath`), è quello della tab. Le viste diff
  contano come file.
- **Freschezza:** immediata, è stato locale.
- **Nascosto quando:** 0 file aperti.
- **Tooltip:** «4 file aperti in questo progetto» e i nomi dei primi tre.
- **Da costruire:** un selettore puro `openFileCount(panes, projectPath)` in `lib/`, testabile senza
  montare la barra.

### 2.4 Budget — «1%/30%»

- **Fonte:** `useWeeklyBudgets()` (`client/src/hooks/useWeeklyBudgets.ts`, USAGE-33), riga
  `WeeklyBudgetRow` del progetto (`shared/usage-shapes.ts`): `usedPct` è la quota della settimana
  Claude usata, `capPct` il tetto in vigore. Il formato «1%/30%» è esattamente `usedPct/capPct`,
  formattati con `formatPct` dello stesso modulo.
- **Non è** il `ProjectQuotaMeter` della sidebar («70%», quota delle ultime 24 h su `limit`, da
  `useProjectQuota`): sono due misure diverse e la tab ne mostra una sola, quella del requisito.
  Se il progetto è in pausa (`useProjectPause`), il budget mostra la parola della pausa, come il
  meter della sidebar, perché è l'informazione che conta di più.
- **Freschezza:** poll 60 s, uno per tutta l'app.
- **Tono:** neutro; avviso da 80% di `capPct`; pericolo con `over === true` (stessi colori di
  `quotaTone`).
- **Nascosto quando:** nessuna riga per il progetto (progetto senza budget sul hub).
- **Tooltip:** «Settimana Claude: 1% usato su un tetto del 30%», più «alzato fino a …» se
  `capSource === 'raised'`.

### 2.5 Board del progetto per stato — «4 · 2 · 1» (LAYOUT-USAB-10)

- **Fonte:** `boardTasksStore` (`useBoardTasks`), la stessa lista che leggono la sidebar e
  `useBoardTabCounts` (`components/Layout/BoardTabCounts.tsx`), ristretta alla famiglia di board del
  progetto (`useBoardFamilyIds`, che include i progetti accorpati).
- **Da cambiare:** `SUMMARY_STATUSES` (`lib/boardTabCounts.ts`) oggi è `['review', 'in_progress']`.
  LAYOUT-USAB-10 chiede anche «da fare». Serve una seconda lista, `STATE_STRIP_STATUSES =
  ['todo', 'in_progress', 'review']`, per la tab di progetto e la riga in sidebar, senza toccare quella
  dello slot. «Review» conta come oggi (`reviewWaitingOf`, passi compresi).
- **Colori:** quelli delle colonne della board globale, `STATUS_ICON_COLOR` in
  `components/Board/constants.ts`, con il glifo vero della colonna (`StatusIcon`), come la riga
  della board in sidebar: importati, non copiati.
- **Nascosto quando:** gli zeri non si mostrano (come oggi); una board senza lavoro aperto non mostra
  niente.
- **Tooltip:** uno per numero, col nome dello stato («Da fare: 4»).
- **Caduta:** i tre numeri sono **un blocco unico**: cadono insieme e tornano nel tooltip dello slot,
  che li ha già.

## 3. Piano di caduta delle larghezze

### 3.1 Cosa c'è oggi

- `PaneTabBar.tsx` dà a ogni tab una larghezza naturale **fissa**: `TAB_W = 150`, 200 per un browser,
  300 per il browser attivo. È questa costante che manda il titolo su due righe o lo tronca a metà
  mentre la barra ha spazio (P8).
- `tabDensity.ts` sceglie una modalità per tutta la striscia: `full` (larghezze naturali),
  `compact` (si stringe in parti uguali fino a 76 px, 120 per l'attiva), `square` (quadrati,
  attiva ≥ 96 px), `scroll`.
- Il titolo ha un minimo di 56 px (`min-w-14`, TABSLOT-01), 24 px in `compact` stretto.

### 3.2 Cosa cambia

La larghezza naturale di una tab non è più una costante: diventa una **scala di larghezze**, una per
gradino di caduta. `tabDensity` riceve la scala al posto del numero e scende i gradini prima di
entrare in `compact`.

Larghezze di riferimento (a `text-mini`, cifre `tabular-nums`; da misurare una volta nel test e
tenere come costanti):

| Parte | Larghezza |
|---|---|
| Icona d'apertura + margini | 14 + 2 × 8 |
| Indicatore a una cifra (icona 10, spazio 2, cifra) | ~20 |
| Budget «1%/30%» (icona + testo) | ~44 |
| Blocco board «4 · 2 · 1» | ~44 |
| Spazio fra indicatori | 4 (`spacing.xs`) |
| Slot | 20 (fisso) |
| Titolo, minimo | 56 |
| Titolo, massimo | 320, poi tronca anche con spazio libero |

Il titolo si misura con `measureText` su un canvas nel font della tab, una volta per stringa
(cache), senza leggere il DOM: misurarlo dal layout creerebbe un ciclo misura → larghezza → misura.

### 3.3 I gradini, in ordine

Per una tab di **progetto**:

| Gradino | Titolo | Indicatori visibili |
|---|---|---|
| 0 | intero (≤ 320) | git, processi, file, budget |
| 1 | intero | git, processi, budget — **cade file** |
| 2 | intero | git, budget — **cade processi** |
| 3 | intero | budget — **cade git** |
| 4 | senza prefisso poco informativo | budget |
| 5 | troncato in fondo, fino a 56 | budget |
| 6 | 56 | — **cade budget** |
| poi | `compact`, `square`, `scroll` di `tabDensity`, come oggi | — |

Per la tab della **board di un progetto**: gradino 0 titolo intero + blocco board; 1 senza prefisso;
2 troncato fino a 56; 3 cade il blocco (i numeri tornano nel tooltip dello slot); poi `compact`.

Per **ogni altra tab**: 0 intero; 1 senza prefisso; 2 troncato fino a 56; poi `compact`.

Interpretazione dei requisiti, da confermare in review:

- LAYOUT-USAB-04 dice che file, processi e git cadono «senza spingere il titolo sotto la sua larghezza
  minima» e che il budget «resta finché il titolo ha la sua larghezza minima». Qui git, processi e
  file cadono **prima** che il titolo si accorci (gradini 1-3): il titolo è l'informazione primaria e
  LAYOUT-USAB-02 lo vuole intero finché c'è spazio. Il budget invece resta mentre il titolo si
  accorcia, e cade solo quando il titolo è arrivato a 56.
- «Prefisso poco informativo» (LAYOUT-USAB-02): il testo prima di «: » quando è una delle etichette di
  tipo che la tab già dice con l'icona («Sotto-argomento», «Card», «Topic», «Chat»). Lista chiusa in un
  modulo, non un'euristica sui due punti: «Fix: login» non deve diventare «login».

### 3.4 Come scende la striscia, non la singola tab

Con più tab, i gradini si scendono **a livelli**, non una tab alla volta: prima tutte le tab scendono
al gradino 1, poi tutte al 2, e così via. Così due tab di progetto affiancate mostrano sempre gli
stessi tipi di indicatore, e lo sguardo non deve cercare il git in una sì e in una no. Dentro un
gradino di titolo (5), lo spazio si toglie in parti uguali come fa già `compact`.

Regole che restano:

- **Nessuna tab cambia larghezza sotto il puntatore:** la chiusura di una tab congela ancora la
  striscia (`frozenDensity`) finché il puntatore non esce.
- **Isteresi:** un indicatore caduto torna solo quando c'è il suo spazio **più 8 px**. Senza, un
  numero che passa da «9» a «10» o un ridimensionamento lento farebbero sfarfallare l'indicatore.
- **Un numero che cambia non sposta il titolo:** la larghezza di un indicatore si calcola sulla cifra
  massima della sua classe (1, 2, «99+»), non sul valore di adesso.
- **Il titolo intero è sempre nel tooltip**, anche al gradino 0 quando supera i 320 px.

### 3.5 Esempi

- **1440, una sola tab di progetto «Sotto-argomento: testata del turno»**, 3 modificati, 2 processi,
  1%/30%: gradino 0, titolo intero su una riga, «3», «2», «1%/30%» con tooltip (scenari di
  LAYOUT-USAB-02 e LAYOUT-USAB-04).
- **1440, la stessa tab con dieci tab accanto:** la striscia scende al gradino in cui tutte stanno;
  con ~1100 px utili per undici tab (~100 px l'una) le tab di progetto arrivano al gradino 5 o 6, cioè
  titolo a 56 col budget o senza; le chat restano a titolo troncato.
- **1024, dodici tab:** i minimi di `compact` (76 × 11 + 120 = 956 px) non entrano nello spazio della
  barra accanto alla sidebar, quindi si va in `square` come oggi; ogni titolo è su una riga e intero nel
  tooltip (scenario di LAYOUT-USAB-02).
- **375, board di progetto con dieci tab:** il blocco board cade, i conteggi sono nel tooltip dello
  slot, il titolo non scende sotto il minimo (scenario di LAYOUT-USAB-10).

## 4. Dove va il codice e come si prova

- `client/src/components/Layout/tabFace.ts` (nuovo, puro): data la tab (tipo, titolo misurato,
  indicatori presenti) restituisce la scala dei gradini, ciascuno con la sua larghezza.
- `tabDensity.ts`: accetta la scala per tab al posto di `naturalPx` e restituisce per ogni tab
  larghezza **e** gradino; le modalità `compact`/`square`/`scroll` restano sotto l'ultimo gradino.
- `TabSlot.tsx`: un `TabIndicators` (git, processi, file, budget) e un `BoardStateStrip` (numeri per
  stato), ognuno con i suoi hook; `PaneTabBar` passa il gradino e loro mostrano solo ciò che il
  gradino ammette.
- Test unitari che nominano i requisiti: `tabFace.test.ts` (LAYOUT-USAB-02 prefissi e troncamento;
  LAYOUT-USAB-04 ordine file → processi → git → budget; LAYOUT-USAB-10 blocco board), estensione di
  `tabDensity.test.ts` (discesa a livelli, isteresi). E2E a 1440, 1024 e 375 con i dati di esempio del
  change, prova prima/dopo sui riquadri P8 e P14.
