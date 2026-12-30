/**
 * Canonical "selected / current" surface — ONE neutral raised-card look shared
 * by the tab bar (the focused tab) and the sidebar (the focused row/folder), so
 * selection reads identically on both surfaces.
 *
 * Deliberately NEUTRAL (no blue/green tint, no coloured accent bar): the old
 * primary-blue sidebar highlight read as "random" next to near-invisible tabs.
 * Now the focused thing looks the same everywhere — a subtly raised card.
 *
 * Tabs are rounded pills and add their own `rounded-md`; sidebar rows apply
 * these classes full-width. The shared part is the fill + ring + shadow + text.
 */
import { attentionSurface } from './attentionSurfaces';
import type { CSSProperties } from 'react';
import type { AttentionTier } from '../types';
// A clean FILL only — no ring/shadow. On full-width sidebar rows a ring+shadow
// bled onto neighbours (focused folder + its active child read as "overlapping"
// rows), and made merely-open rows look selected. A single solid fill is
// unambiguous and never collides with an adjacent row.
/* IL RAMO `max-md:` VA DATO A TUTTA LA SCALA, non a metà.
 *
 * Sotto i 768px il riposo sale a 0.08/0.10 (RESTING_FILL_MOBILE): là il fondo
 * della pagina collassa sul chrome e a 0.05 una card non si stacca più. Ma il
 * rialzo era arrivato solo al riposo, e la selezione era rimasta ai valori
 * pensati per un riposo TRASPARENTE — 0.06 in chiaro, cioè MENO del riposo
 * stesso: sul telefono, in tema chiaro, la riga selezionata era più chiara di
 * quelle a riposo. Il verso della scala si invertiva.
 *
 * I valori mobile non sono inventati: sono il gradino del desktop (dove il
 * riposo è trasparente, quindi selezione = 0.06 chiaro / 0.14 scuro) sommato al
 * riposo mobile. 0.08+0.06 = 0.14 e 0.10+0.14 = 0.24, arrotondato a 0.22 perché
 * oltre il bianco comincia a leggersi come un fill di attenzione. Stessa
 * aritmetica per il gradino «attiva ma non a fuoco».
 */
export const SELECTED_SURFACE =
  'bg-black/[0.06] dark:bg-white/[0.14] text-app-text ' +
  'max-md:bg-black/[0.14] max-md:dark:bg-white/[0.22]';

/**
 * Softer sibling of SELECTED_SURFACE: a tab that is the active one in a SPLIT
 * group that doesn't currently own focus. Visible within its group, but clearly
 * a step below the focused surface so only ONE thing reads as "current".
 */
export const SELECTED_SURFACE_SOFT =
  'bg-black/[0.03] dark:bg-white/[0.06] text-app-text-secondary ' +
  'max-md:bg-black/[0.11] max-md:dark:bg-white/[0.16]';

/**
 * The RESTING state of the same card grammar: an interactive surface that is
 * not selected (an inactive tab, a sidebar header button). One step quieter
 * than SELECTED_SURFACE_SOFT at rest, raising on hover. Extracted from the
 * tab bar's inline classes (PaneTabBar) so the sidebar header's Search / Add
 * buttons read as the exact same family of controls as the tabs.
 *
 * MISURATO, e alzato di una tacca il 2026-08-06. A riposo era 0.03/0.04: sul
 * chrome nuovo — più scuro in dark, più tinto in light — un rialzo così tenue
 * cade sotto la soglia di percettibilità (1,1:1) e la tessera fissata a riposo
 * smette di staccarsi dal fondo: dark 1,073:1, light 1,068:1. A 0.05/0.06
 * risale a 1,115 e 1,122. Sulla pagina (`--bg`, dove vivono le tab) il rialzo
 * diventa un filo più netto: è un guadagno, non un effetto collaterale.
 */
/**
 * IL FONDO DI UNA TAB A RIPOSO SUL TELEFONO, e adesso è UNO.
 *
 * Ce n'erano due, e non erano due gusti: erano lo stesso valore prima e dopo una
 * correzione, applicata a metà delle superfici. Il commento qui sotto lo dice
 * già — a 0.05/0.06 il fondo di una tab stacca di 1,10:1 in scuro e 1,12:1 in
 * chiaro, cioè è appoggiato sulla soglia di percettibilità, e a 0.08/0.10 sale
 * a 1,18 e 1,25. Quella correzione è arrivata a `RESTING_SURFACE`, quindi alle
 * tessere fissate e alle tab della barra; le RIGHE della colonna, che il fondo
 * mobile se lo scrivevano a mano dentro `sidebarRowCard`, sono rimaste a
 * 0.05/0.07 — cioè al valore già misurato come troppo debole su questo schermo.
 *
 * Misurato a 390×844 prima di toccare niente: tessera `oklab(0 0 0 / 0.08)`,
 * riga `oklab(0 0 0 / 0.05)`, una accanto all'altra nella stessa colonna. È «i
 * colori non sono coerenti fra le tab» (Attilio, 09/08), ed era vero.
 *
 * Sta qui come costante e non come stringa ricopiata perché il difetto era
 * esattamente la copia: due posti che dicono la stessa cosa divergono al primo
 * che viene corretto da solo.
 */

/**
 * THE SAME GRAMMAR, WITH BODY: the three surfaces AS THE CHROME BAR WEARS THEM.
 *
 * A tab in the chrome bar is no longer a card on a chrome fill. The bar paints
 * nothing and blurs nothing (CHROME-01, 29/08), so a tab sits DIRECTLY on the
 * transcript, and at the desktop alphas above you could read the text through
 * it - reported on 30/08.
 *
 * The numbers are not invented. This file already measured the same problem one
 * breakpoint away: at rest, 0.05/0.06 steps off its ground by 1.10:1 and
 * 1.12:1, "on the threshold of perceptibility", and the mobile branch was
 * lifted to 0.08/0.10 to reach 1.18:1 and 1.25:1. The desktop kept the values
 * that had already been judged too faint - which was survivable while a chrome
 * fill sat underneath, and stopped being survivable when it went away.
 *
 * So: the measured-readable step, plus one, because the ground here is not a
 * flat fill but MOVING TEXT, and a card has to beat the darkest thing that can
 * slide under it, not the average.
 *
 * Only the chrome bar takes these. The sidebar rows keep the originals: they
 * sit on the sidebar's own fill, which never moved and never needed body.
 */
export const TAB_RESTING_SURFACE =
  'bg-[var(--tab-bg-rest)] hover:bg-[var(--tab-bg-rest-hover)]';

export const TAB_SELECTED_SURFACE =
  'bg-[var(--tab-bg-sel)] text-app-text';

export const TAB_SELECTED_SURFACE_SOFT =
  'bg-[var(--tab-bg-soft)] text-app-text-secondary';

/** The tab in front drawn as a window's title (tabs at the side): no fill and
 *  no edge at rest (`.tab-as-title` in index.css), the selected tab's fill
 *  under the pointer. */
export const TAB_AS_TITLE_SURFACE =
  'tab-as-title bg-transparent hover:bg-[var(--tab-bg-sel)]';

/** The column's toggle where it sits on the tab strip (the column away, or
 *  no pane open): a strip tab at rest, its surface, edge and ink (25/11: the
 *  sidebar's buttons wear the tabs' colours). */
export const STRIP_TOGGLE_SURFACE =
  `edge-lit ${TAB_RESTING_SURFACE} text-app-text-secondary hover:text-app-text`;

export const RESTING_FILL_MOBILE = 'max-md:bg-black/[0.08] max-md:dark:bg-white/[0.10]';
/** The open tabs' resting ground on its own, for a surface that holds rows
 *  (an open island) and so takes no hover of its own: the rows inside it do. */
const RESTING_FILL = 'bg-black/[0.05] dark:bg-white/[0.06]';
export const SIDEBAR_FLOAT_GROUND = `sidebar-float-ground edge-lit rounded-lg pointer-events-none ${RESTING_FILL}`; // header and foot ground (index.css): a tab's corners, edge and tone
export const RESTING_SURFACE =
  `${RESTING_FILL} hover:bg-black/[0.08] dark:hover:bg-white/[0.10] ` +
  // SOTTO I 768px IL RIALZO CRESCE, e prende il posto di una linea.
  //
  // Attilio ha chiesto «una linea separatrice per ogni tab principale, se ha
  // senso». Non ce l'ha: una tab è già una CARD — fondo suo, `gap-0.5` fra una
  // e l'altra, angoli arrotondati — e questo file vieta esplicitamente le
  // hairline fra card impilate («fra righe adiacenti i due capelli di un bordo
  // si leggono come LINEE DIVISORIE, esattamente ciò che stiamo togliendo»).
  // Una linea sarebbe una terza cosa che ripete quello che fill e gap dicono
  // già.
  //
  // Il problema vero era un altro, ed è MISURATO: da quando su mobile le tre
  // superfici collassano in una, il fondo di una tab a riposo stacca di
  // 1,10:1 in scuro e 1,12:1 in chiaro — cioè è appoggiato sulla soglia di
  // percettibilità, e i confini fra tab si perdono. Non manca un separatore:
  // manca il contrasto della card che il separatore avrebbe mascherato.
  // A 0.08/0.10 sale a 1,18:1 e 1,25:1, e i bordi si leggono senza aggiungere
  // un tratto. Solo sotto i 768px: sul desktop il fondo è più chiaro e il
  // rialzo attuale si vede già.
  RESTING_FILL_MOBILE + ' ' +
  'max-md:hover:bg-black/[0.12] max-md:dark:hover:bg-white/[0.14]';

/**
 * UN COMANDO, non una superficie: il «+», il cerca, il tasto che riapre la
 * colonna. Fondo OPACO, non un'alpha.
 *
 * Attilio, 07/08: «non dovrebbe essere trasparente il +, e a questo punto fare
 * uguale il relativo tasto di apertura sidebar». Aveva ragione due volte.
 *
 * · {@link RESTING_SURFACE} è un rialzo in ALPHA, e va benissimo per ciò che è
 *   una SUPERFICIE — una tab a riposo, una tessera fissata: cose che stanno sul
 *   piano e si distinguono appena. Un comando no: un comando deve leggersi come
 *   un oggetto separato da premere, e a 0,05 di nero su un chrome grigio è una
 *   sfumatura, non un bottone.
 * · E i due erano diversi fra loro senza motivo: il «+» in alpha, il tasto che
 *   riapre la colonna opaco (`bg-elevated`) — due controlli gemelli, due
 *   trattamenti.
 *
 * È una CLASSE (index.css) e non una coppia di utility Tailwind, e il motivo è
 * la shell mac: lì tutto il chrome è una lastra translucida, e un fondo opaco
 * appoggiato sopra non partecipa al vetro — «da app mi sembrano di uno schema
 * di colore diverso rispetto al grigio blur». Il colore lo deve decidere la
 * PIATTAFORMA (opaco sul web, alpha sotto vibrancy), e una decisione che dipende
 * dall'ambiente vive nel CSS, non in una stringa di classi che il chiamante
 * incolla. Il dettaglio, coi numeri, sta accanto alla regola.
 *
 * Fuori dalla shell il token è `--bg-elevated` e non `--bg-surface`:
 * quest'ultimo COLLASSA sul chrome sotto i 768px, quindi un comando dipinto con
 * quello sparirebbe nel fondo proprio sul telefono. Va accompagnato da
 * `edge-lit`, che gli dà il bordo: senza, su un fondo vicino, resta una macchia
 * senza contorno.
 */
export const RAISED_CONTROL = 'raised-control';

/**
 * LA COMPENSAZIONE OTTICA di un comando «glifo + scorciatoia».
 *
 * Attilio, 07/08: «il ⌘N ha la stessa distanza a destra e a sinistra? Mi sembra
 * che a destra sia un pochino più piccolo». Il box è simmetrico — misurato,
 * `padding: 0 8px` e i due bordi cadono esatti a 8,0 e 8,0 — ma l'INCHIOSTRO
 * no, ed è l'inchiostro che l'occhio misura:
 *
 *  · a sinistra c'è un'icona lucide, disegnata dentro un riquadro da 24 con il
 *    tratto che va da 4 a 20: due terzi del box, quindi a `size=14` porta con sé
 *    ~2,3px di aria per lato che il padding NON vede;
 *  · a destra c'è del TESTO («⌘N»), che il suo box lo riempie quasi tutto —
 *    resta meno di un pixel di margine laterale.
 *
 * Somma: ~10,3px di vuoto a sinistra contro ~8,8 a destra. Un pixel e mezzo, ed
 * era visibile. Si toglie dal padding sinistro quello che il glifo regala già:
 * 6 + 2,3 = 8,3 contro 8 + 0,8 = 8,8, cioè mezzo pixel di scarto invece di uno e
 * mezzo — sotto la soglia in cui un bordo si legge storto.
 *
 * Vale SOLO per il caso «icona a sinistra, testo a destra». Un comando con la
 * sola icona è centrato dal `justify-center` e non ha niente da compensare.
 */
export const GLYPH_KBD_PADDING = { paddingLeft: 6, paddingRight: 8 } as const;

/**
 * L'HOVER dentro la sidebar, e perché non è `hover:bg-app-hover`.
 *
 * `--bg-hover` è un colore OPACO calibrato su `--bg-surface` (le pane di
 * contenuto). La sidebar non è più quella superficie: dal 2026-08-06 è
 * `--chrome-bg`, un gradino SOTTO la pagina. Su un chrome più scuro un opaco
 * tarato per un fondo più chiaro si muove nel verso sbagliato — in tema chiaro
 * `#f5f5f5` su `#ebeef2` SCHIARISCE mentre la selezione (`bg-black/[0.06]`)
 * SCURISCE: due stati della stessa riga che vanno in direzioni opposte.
 *
 * Un rialzo in ALPHA non ha questo problema: si compone su qualunque fondo e
 * segue il tema da sé. La scala della riga è quindi una sola, in tre gradini:
 * riposo trasparente → hover 0.05/0.08 → selezionata 0.06/0.14
 * (SELECTED_SURFACE). Vale per ogni superficie che sta SUL chrome; le pane di
 * contenuto continuano a usare `hover:bg-app-hover`.
 *
 * I due numeri sono misurati sul chrome, non scelti: a 0.04/0.07 l'hover dava
 * 1,091:1 in chiaro — sotto la soglia di percettibilità di 1,1 — cioè una riga
 * in hover che non si accendeva. A 0.05/0.08 sono 1,115:1 e 1,182:1.
 */
export const SIDEBAR_HOVER =
  'hover:bg-black/[0.05] dark:hover:bg-white/[0.08]';

/**
 * Lo stesso rialzo di {@link SIDEBAR_HOVER}, ma ACCESO: il bottone di chrome
 * che tiene aperto il suo menu. È il gemello dell'idioma già in uso
 * (`aperto ? 'bg-app-hover' : 'hover:bg-app-hover'`) — un controllo aperto si
 * legge come se ci stessi sopra col mouse — riscritto in alpha per gli stessi
 * due numeri, così i due stati non possono divergere.
 */
export const SIDEBAR_ACTIVE = 'bg-black/[0.05] dark:bg-white/[0.08]';

// The "needs you" fills and the text that sits on them live in `attentionSurfaces.ts`.
export * from './attentionSurfaces';

/**
 * Canonical horizontal padding for a "row of content" — a tab-bar tab AND a
 * sidebar row — so the content inset reads identically on both surfaces. Tabs
 * used to be `px-2.5` (10px) while every sidebar row is `px-2` (8px), which made
 * the tabs look roomier on the left and right than the rows beneath them. One
 * shared value keeps them in lockstep; change it here and both surfaces move
 * together. (The sidebar PROJECT header is the one intentional exception — it
 * tightens its LEFT padding so the accordion chevron sits closer to the edge,
 * but keeps this value on the right so the trailing loaders stay aligned.)
 */
export const ROW_PX = 'px-2';

/**
 * L'ARIA FRA I PEZZI DENTRO UNA RIGA — il glifo e il nome, il nome e i comandi.
 *
 * Il gemello interno di {@link ROW_PX}: quello dice quanto la riga rientra dai
 * suoi bordi, questo quanto respirano le cose che ci stanno dentro. Erano tre
 * numeri per la stessa distanza — 8 (`gap-2`) su otto superfici, 6 (`gap-1.5`)
 * su quattro, 4 (`gap-1`) su due — e otto contro sei si vede benissimo mettendo
 * una tessera fissata sopra una riga, che è come la colonna si guarda sempre.
 *
 * Otto, e non sei, per due ragioni che tirano nello stesso verso:
 *
 *  · è la MAGGIORANZA di ciò che l'app disegna davvero, e il commento di
 *    `TopicTree` lo dichiarava già lo standard («il passo che ogni altra riga con
 *    un glifo usa fra l'icona e il nome») mentre {@link SECTION_CARD} — cioè la
 *    costante — stava a sei: la libreria era in minoranza rispetto ai suoi
 *    clienti;
 *  · la lamentela da cui viene questo giro è che le cose sono strette, non
 *    larghe. Fra due valori si sale, come si era già saliti a 13px per
 *    {@link TAB_LABEL}.
 *
 * NON è {@link TAB_GAP_CLASS} (6): quello è lo spazio FRA due card, questo è lo
 * spazio DENTRO una. Sono due domande diverse e possono avere due risposte
 * diverse — il difetto era che ognuna ne aveva tre.
 */
export const ROW_GAP = 'gap-2';

/**
 * IL TESTO DI UNA TAB, ovunque una tab si presenti: la barra delle pane, la
 * tessera fissata, la riga di un progetto nella colonna.
 *
 * Erano tre tipografie diverse per tre presentazioni della STESSA cosa —
 * misurate: la tab a 11px medium, la tessera a 11px normale, la riga di
 * progetto a 13px medium — più tre colori diversi a riposo. «Le tab progetti
 * sono ancora grige e sono diverse anche in peso, allineiamo tutto» (Attilio,
 * 08/08).
 *
 * Tre decisioni, e una sola ragione dietro tutte:
 *
 *  · **13px**, che è la misura più GRANDE delle tre e non un compromesso a
 *    metà: la lamentela era che i corpi sembrano piccoli, quindi si sale.
 *  · **medium** per tutte: il peso non è un modo di dire «questa è meno
 *    importante», è parte dell'identità del carattere.
 *  · **testo pieno** per tutte. A dire quale tab è quella corrente ci pensa la
 *    SUPERFICIE — è la regola che questo file già dichiara («at rest the card is
 *    transparent, so only the current/hovered/needy row reads as a filled
 *    tab»). Spegnere anche il testo diceva la stessa cosa due volte, e la
 *    seconda la diceva male: una tab a riposo diventava illeggibile da lontano.
 *
 * Chi ha bisogno di un tono diverso — un progetto tutto archiviato, una riga
 * dentro un fill di attenzione — lo aggiunge DOPO, sovrascrivendo: qui c'è la
 * base, non l'ultima parola.
 */
/*
 * E LA MISURA È DUE, PERCHÉ GLI SCHERMI SONO DUE — ma le superfici no.
 *
 * Sopra c'è scritto «13px, che è la misura più GRANDE delle tre». Era vero fra
 * quelle tre, ma ne mancava una: le RIGHE della colonna, che non passavano di
 * qui e stavano già a `text-body-lg md:text-prose` (TopicItem, TopicTree). Cioè
 * sul telefono una riga era 14 e la tessera fissata accanto a lei 13 — misurato
 * a 390×844, nella stessa colonna, una sopra l'altra.
 *
 * Si allinea verso l'ALTO, non verso il basso: la lamentela da cui viene questo
 * blocco era che i corpi sembrano piccoli, quindi a muoversi è la tessera che
 * sale a 14, non la riga che scende a 13. Sul desktop restano tutte 13, dove
 * quel numero era già stato scelto e misurato.
 */
/**
 * LA SCALA E IL PESO, SENZA IL COLORE — e i due assi vanno separati.
 *
 * `TAB_LABEL` porta anche `text-app-text`, e va benissimo per una tab o una
 * tessera, che il proprio tono se lo scelgono lì. Non va bene per le RIGHE
 * dell'albero: là il tono lo decide `sidebarRowCard` in funzione dello stato
 * (`text-app-text-secondary` a riposo, `text-app-text` da aperta, `text-inherit`
 * su un fill di attenzione). Mettendo le due stringhe sullo stesso elemento
 * finiscono ENTRAMBE nel `class`, e a specificità pari vince chi il bundle
 * emette per ultimo — non chi viene dopo nella stringa. È lo stesso baco che
 * `sidebarRowCard` documenta in testa («l'ordine della stringa non è la
 * cascata»), e lì era costato quattro stati dipinti con un fondo solo.
 *
 * Quindi: chi ha un tono suo prende {@link TAB_LABEL}, chi lo calcola prende
 * questo. Un asse per volta.
 */
/**
 * `leading-5` NON è cosmesi: è ciò che rende la centratura verticale un numero
 * INTERO. Senza interlinea esplicita l'etichetta eredita quella del body (1.5),
 * cioè 19,5px su un carattere da 13 — e in una tab alta 28 il conto è
 * (28 − 19,5) / 2 = 4,25. La riga di testo nasce su un quarto di pixel: il
 * rasterizzatore la spalma su due righe di sub-pixel e il testo si legge
 * «leggermente più su» e più molle, che è esattamente il difetto riportato
 * («il testo della tab non è ben centrato verticalmente», Attilio, 10/08).
 * Con 20 il conto fa 4 tondi in una tab da 28, 8 in una da 36 e 7 nella riga di
 * sidebar da 34 — le tre superfici che condividono questa classe.
 *
 * 20 e non meno: `truncate` porta `overflow:hidden`, e un'interlinea più stretta
 * dell'altezza del carattere taglia le discendenti (già successo, vedi la nota
 * su truncate + leading-none). 1,21em di Inter a 14px fanno 16,9 < 20.
 *
 * AND THE HALF PIXEL THAT REMAINS CANNOT BE TAKEN AWAY. With the baseline on a
 * whole pixel, the rectangle the eye calls "the label" (cap height down to the
 * baseline) still sits below the row's axis, because its centre is half a cap
 * height from the baseline. Measured with `tests/manual/win-label-ink.js`, a
 * 28px tab and a 13px face:
 *
 *   Windows, Segoe UI    ascent 14  descent 3  cap 9.00   +0.50
 *   macOS,  system-ui    ascent 13  descent 3  cap 9.16   +0.42
 *
 * That is the reported defect ("the label of the sidebar tabs is not vertically
 * aligned", Windows, 30/08). The obvious cure - `text-box-edge: cap alphabetic`,
 * the same trim that centres the digit of the count pill in `cap-box` - REALLY
 * DOES REMOVE IT (measured: 0.00 on both engines, tails intact with 0.35em of
 * padding), and in exchange the baseline is born on a half pixel:
 * `tab-label-baseline.spec.ts` goes red on LABEL-1 and LABEL-2, which is the
 * worse defect already cured here once (the text reads higher and softer).
 *
 * This is not a choice between two tastes, it is arithmetic: the centre of the
 * cap box sits `cap/2` from the baseline, and with a cap of 9 (Windows) or 9.16
 * (macOS) that point lands on a half pixel whenever the baseline lands on a
 * whole one. No card height and no line height reconcile them, because on macOS
 * the cap height is not even an integer. So the grid wins and the half pixel
 * stays: whoever reopens this, reopen it holding these numbers.
 */
export const TAB_LABEL_TYPE = 'text-body-lg md:text-prose font-medium leading-5';
export const TAB_LABEL = `${TAB_LABEL_TYPE} text-app-text`;
/**
 * A surface's name used as a title (the phone's header, the desktop cell's
 * title tab): it wraps to a second line instead of truncating, then ellipsis.
 * `leading-tight` is what makes two lines fit the 40px phone row and the 34px
 * title tab without growing either.
 */
export const TITLE_WRAP = 'line-clamp-2 break-words whitespace-normal leading-tight';
/** The phone header's title: `TAB_LABEL`'s type without its `leading-5`, so
 *  the wrap's `leading-tight` is the only line height on the element and no
 *  CSS order decides between two. */
export const TITLE_LABEL = `text-body-lg md:text-prose font-medium text-app-text ${TITLE_WRAP}`;

/**
 * The single horizontal inset (px) of a list of tabs/rows from its panel edge —
 * SHARED by the sidebar AND the tab bar so the two lists line up at the sides
 * AND so a list item's side gap equals a tab's TOP/BOTTOM gap (the spacing reads
 * the same horizontally and vertically). 6px = the vertical breathing room
 * around a tab in the tab bar: the chrome row is 40px tall, a tab is 28px, so
 * (40 − 28) / 2 = 6px above and below each tab. Matching that exactly is why it
 * is 6 and not the old 4 (`py-1`, which is only part of that gap) or 8.
 * Used as: the sidebar card's edge margin (the `mx-1.5` class in `sidebarRowCard`
 * is its class-equivalent), the depth-0 base for sidebar row indentation, and
 * the tab strip's left/right padding (PaneTabBar). Keep them all in step here.
 */
export const ROW_INSET = 6;

/**
 * THE TOP ROW OF THE PHONE FLOATS OVER THE LIST, so the list needs to know how
 * much room to leave for it before it starts.
 *
 * Asked from a phone (card 1e015ad6): the top row must have no ground of its
 * own, so that the tabs scroll UNDER it and under the safe-area band, the way a
 * native list does. That only works if the row is out of the flow and the room
 * it needs lives INSIDE the scroller, as its padding: a padding on the column
 * itself would move the scroller down, and nothing would ever pass behind.
 *
 * Two names, one number, and the number is only ever written here: the sidebar
 * declares the property, the scrolling column reads it. On a desktop the header
 * floats too (23/12, `.sidebar-float` in index.css), and the property is its
 * height plus what its own air under its buttons leaves of {@link COLUMN_GAP}:
 * 0 with the tabs at the side (34 buttons in a 46 row, already one step), half
 * of it with the strip (34 in its 40 row).
 *
 * On a phone it is the safe area and one {@link COLUMN_GAP}: the home has no
 * top row (MOBILE-CHROME-07), so at rest the first row sits one step under the
 * status bar and the rows that scroll pass behind it.
 */
export const SIDEBAR_SCROLL_TOP_PROPERTY = '--sidebar-scroll-top';
/**
 * The same arrangement at the other end. The phone's button row has no ground
 * either (`MobileChromeBar`), so a column that stops where the row begins shows
 * a row sliced in half and nothing ever travels behind the buttons. The room the
 * row needs is therefore a spacer INSIDE the scroller: the last tab clears the
 * buttons at rest, and everything above it passes underneath. On a
 * desktop it is the measured height of the column's foot, which floats as well.
 */
export const SIDEBAR_SCROLL_BOTTOM_PROPERTY = '--sidebar-scroll-bottom';
/**
 * The same arrangement for the screens that fill the phone's main area. The app
 * root normally reserves the button row's band as padding, so a scroller stops
 * where the row begins. A screen that lists the pane ids in `BAND_OWNER_PANES`
 * (App) hands the band back: the root keeps none of it and publishes its height
 * here instead, and the screen spends it itself: a trailing spacer in its
 * scroller (`.scroll-under-chrome`), a lift on whatever floats above the bottom.
 * `0px` everywhere else, so every reader is a no-op off the phone and on the
 * screens that still let the root reserve the band.
 */
export const BAND_OWN_PROPERTY = '--mobile-band-own-h';

/**
 * The phone's notices («Reconnecting…», unsent messages) float above the
 * composer of the chat in front instead of taking room under it: reserved
 * there, a notice that came and went pushed the field up by 69 px and put it
 * back, on every reload over a slow link (23/12). The chat publishes both on
 * the document (`useNoticeOverComposer`): the room the notices reserve at the
 * foot of the screen, and how high its composer block reaches.
 */
export const NOTICE_RESERVE_PROPERTY = '--mobile-notice-reserve';
export const NOTICE_LIFT_PROPERTY = '--mobile-notice-lift';
/** What the notices cover of the transcript, on the chat's own root. */
export const CHAT_NOTICE_PROPERTY = '--chat-notice-h';
/** What the notices cover, for that property: their height, or nothing when they stand elsewhere. */
export const chatNoticeHeight = (above: boolean): string => above ? 'var(--mobile-transport-h, 0px)' : '0px';
/** So far from the pane's foot, and above a notice when there is one. */
export const aboveChatNotice = (foot: number | string): string => `calc(${typeof foot === 'number' ? `${foot}px` : foot} + var(${CHAT_NOTICE_PROPERTY}, 0px))`;
/** How far the chat's work row stands over its composer block, on the chat's own root: written by the row while it is drawn (`ChatWorkRow`). */
export const CHAT_ROW_RISE_PROPERTY = '--chat-row-rise';
/** As `aboveChatNotice`, and over the work row: for what floats at the foot of the transcript. The transcript's own foot does not count it, so the row comes and goes without moving the text. */
export const aboveChatRow = (foot: number): string => aboveChatNotice(`${foot}px + var(${CHAT_ROW_RISE_PROPERTY}, 0px)`);
/** The notices' room alone: the foot of a chat, which has no row of buttons (MOBILE-CHROME-16). */
export const MOBILE_CHAT_FOOT_HEIGHT = `var(${NOTICE_RESERVE_PROPERTY}, var(--mobile-transport-h, 0px))`;
/** The buttons' row plus the notices, for every screen but a chat. */
export const MOBILE_FOOT_HEIGHT = `calc(var(--mobile-chrome-h, 0px) + var(${NOTICE_RESERVE_PROPERTY}, var(--mobile-transport-h, 0px)))`;
/**
 * Where the word of a bottom-row button starts: under the glyph, which is CENTRED
 * in the button. Half a 22px glyph (11) plus 2 of air. The word is out of flow so
 * it never moves the glyph off the centre of the button (MOBILE-GEOM-02).
 */
export const BAR_LABEL_TOP = 'calc(50% + 13px)';
/**
 * THE GLYPH OF A BOTTOM-ROW BUTTON, one measure for all five doors.
 *
 * Every door draws a 22 box with the same stroke, and every glyph is chosen so
 * its INK fills about the same square (20 of 22): the boxed or circled form of
 * each icon (search lens, square pen, square board, circle alert, circle face).
 * Before, two doors drew a bare frame (the board's three bars, the person) whose
 * ink was 15 wide against 20 for the others, so they read lighter and smaller.
 * The stroke is a step under lucide's default: at 22 the default 2 reads bolder
 * than the 13 word under it (iOS tab bars and Claude's app both pair a thin,
 * monochrome glyph with a small word). the phone baselines in `tests/visual` show it.
 */
export const BAR_GLYPH = { size: 22, strokeWidth: 1.75 } as const;
/** The face (avatar or initials) is a filled disc: it matches the INK square of
 *  the stroked glyphs (`h-5 w-5`, 20), not their 22 box, or it reads bigger. */
export const BAR_FACE_CLASS = 'h-5 w-5';

/**
 * THE GLYPH BOX OF THE IDENTITY BAND, one measure for all three subjects.
 *
 * The band at the bottom of the sidebar answers three questions - me, my
 * organisations, who is around - and what tells them apart is the FIRST GLYPH
 * of each: the face, the group mark, the people mark. That only works if the
 * three glyphs occupy the same box and start on the same vertical line, and
 * they did not: the face was `h-4` (16px) while the other two were bare 10px
 * marks, and two of the three rows carried a `-mx-1` that cancelled their own
 * padding while the third did not. Measured on the delivery screenshot of
 * 2026-08-21: rows 16, 8 and 11px tall, left edge jumping between x=6 and x=10.
 *
 * 14px (`h-3.5`) and not 16: it is the size the faces already use inside the
 * chips (`Facce`, and the org mark), so the band lines up with what it
 * CONTAINS instead of with what sits above it. The lucide marks are drawn at
 * 10 INSIDE this box and centred: a stroke glyph and a filled disc do not read
 * as the same weight at the same size, so what is shared is the BOX, not the
 * ink. Same rule as {@link ROW_ACTION_BOX} - the box is fixed, the glyph
 * breathes inside it - and `identityGlyph.test.ts` pins it.
 */
export const IDENTITY_GLYPH_BOX = 'h-3.5 w-3.5';
/** The lucide mark drawn inside {@link IDENTITY_GLYPH_BOX}, in px. */
export const IDENTITY_GLYPH_INK = 10;
/**
 * IL PASSO DELLA COLONNA, uno solo: la distanza fra due card è la stessa che le
 * separa dal bordo.
 *
 * Ce n'erano due. Le tessere fissate stavano a `TILE_GAP = 6`, le righe a
 * `my-px` — cioè 2px fra una card e l'altra: nella stessa colonna, due ritmi.
 * «I pinhead hanno uno spazio tra di loro diverso» (Attilio, 08/08), ed era
 * vero da entrambe le parti: a 2px due card col fondo si leggono quasi come una
 * fascia continua, che è il difetto da cui veniamo.
 *
 * Sei, e non due, perché è il numero che la colonna già usa lateralmente
 * (`ROW_INSET`): con lo stesso valore su tutti e quattro i lati l'aria attorno a
 * una card è quadrata, e il ritmo si legge come una griglia invece che come una
 * pila. Il valore vive qui e non in `PinnedTiles`, che ora lo importa: erano due
 * numeri d'accordo per caso.
 */
export const COLUMN_GAP = 6;
/**
 * LO STESSO PASSO, GIRATO DI NOVANTA GRADI — e adesso è davvero lo stesso.
 *
 * Fra due tab della barra c'era `gap-0.5`, cioè DUE pixel, e fra due card della
 * colonna sei. Non erano due scelte: erano lo stesso numero prima e dopo una
 * correzione applicata a metà. Il commento di `sidebarRowCard` lo dice ancora
 * («il ritmo verticale segue il passo stretto della tabbar, gap-0.5 = 2px»),
 * ma quel passo verticale è passato a `COLUMN_GAP` il 09/08 mentre l'orizzontale
 * è rimasto indietro: la stessa card, messa in fila, respirava un terzo di
 * quanto respira impilata.
 *
 * «Normalizza spaziature e dimensioni in tutte le tab sia verticali che
 * orizzontali» (Attilio, 09/08). È lo stesso valore, e per questo è la stessa
 * costante: un `gap-1.5` scritto a mano nella barra tornerebbe a poter divergere
 * al primo che tocca uno dei due.
 */
export const TAB_GAP_CLASS = 'gap-1.5';

/**
 * LE DUE ALTEZZE, E SONO DUE APPOSTA.
 *
 * Misurate su tutte le superfici tab-like dell'app, le altezze erano SEI: 44/34,
 * 44/36, 36/28, 28/28, `auto`, e due copie a mano di 44/34. Non erano sei
 * decisioni: erano due famiglie legittime più quattro derive.
 *
 *  · {@link ROW_H} — la RIGA: porta un nome PIÙ una subline, quindi 34 sopra i
 *    768px (la misura che regge due righe di testo) e 44 sotto, che è il minimo
 *    di tap target di iOS.
 *  · {@link CARD_H} — la CARD COMPATTA: una riga sola di testo, nessuna subline.
 *    È la tab della barra, l'intestazione di una sezione, ed è la stessa misura
 *    di {@link ROW_ACTION_BOX} — 36 col dito, 28 col mouse — perché un comando e
 *    la card che gli sta accanto nella stessa riga di chrome devono lasciare lo
 *    stesso respiro (il conto sta in `chromeRowInset`).
 *
 * Il difetto non era avere due famiglie: era che NESSUNA delle due aveva un
 * nome. `ROW_H` viveva locale in `TopicItem.tsx`, ricopiata a mano in
 * `SpaceGroups.tsx` con un commento che ammetteva la copia («è lo stesso numero
 * di ROW_H in TopicTree, scritto qui perché importarlo da lì chiuderebbe un
 * ciclo — il posto suo è lib/selectionStyles»). Eccolo, il posto suo. `CARD_H`
 * stava scritta a mano dentro {@link SECTION_CARD} e una seconda volta in
 * `PaneTabBar`.
 *
 * IL PREDICATO È LA LARGHEZZA, SEMPRE. Nessuna delle due si sceglie con
 * `isTouch`: quanto è alta una riga è una domanda di LAYOUT. `isTouch` resta ai
 * comportamenti — long-press, drag nativo, un comando che l'hover nasconderebbe.
 * Era già la regola scritta in `useMobile`, e la stessa riga la violava
 * scegliendo il ramo con `isTouch` e il box del comando con `md:`.
 */
/** `coarse:h-11` keeps a 768px touch screen (an iPad in portrait is at `md:`) on a 44px row. */
export const ROW_H = 'h-11 md:h-[34px] coarse:h-11';
/**
 * THE HEIGHT OF EVERY ROW OF THE COLUMN (index.css, `.row-one`): a project, a
 * folder, a chat with one line of words or with two, a page, a terminal.
 */
export const ROW_ONE = 'row-one';
/** A project's or a folder's header: the same height, its first count clear of the name button. */
export const ROW_HEAD = `row-head ${ROW_ONE}`;
/** L'altra famiglia — vedi {@link ROW_H}. Uguale a {@link ROW_ACTION_BOX} in
 *  altezza, e l'uguaglianza la blocca `selectionStyles.test.ts`. */
export const CARD_H = 'h-9 md:h-7';

/**
 * A chrome BUTTON drawn as a tab of the column: the bell, search, «+» and the
 * column's toggle in the sidebar header (25/11, the owner: "all the
 * notification and sidebar buttons [must] have the tabs' behaviour, size and
 * colours"). A row's height and a row's corner, never narrower than it is
 * tall; an icon-only one is square ({@link TAB_BUTTON_SQUARE}), one with a
 * shortcut grows to hold it. Its ground comes from {@link tabButton}.
 *
 * The height is {@link TAB_BUTTON_H}, a row's WITHOUT the `coarse:` step of
 * {@link ROW_H}: the rows these buttons sit in (the sidebar header, the
 * window's title row) are 40px from 768px up whatever the pointer, and the
 * column's drag minimum counts 34px buttons. A 44px button on a touch laptop
 * would stick out of the row and, on Windows, run under Search.
 *
 * It replaces the raised, always-visible control ({@link RAISED_CONTROL}) in
 * that header: a tab has no ground at rest, so neither does a button beside
 * the tabs.
 */
export const TAB_BUTTON_H = 'h-11 md:h-[34px]';
export const TAB_BUTTON =
  `${TAB_BUTTON_H} min-w-11 md:min-w-[34px] rounded-lg flex items-center justify-center flex-shrink-0 transition-colors duration-instant`;
export const TAB_BUTTON_SQUARE = 'w-11 md:w-[34px]';
/** One of two that are a pair (back and forward): as tall, 28 wide and touching,
 *  56 together. Two squares would push the «+» out of the column's 256. */
export const TAB_BUTTON_PAIRED =
  `${TAB_BUTTON_H} w-7 rounded-lg flex items-center justify-center flex-shrink-0 transition-colors duration-instant`;
/** {@link TAB_BUTTON_H} from 768px up, as a number for the row arithmetic. */
export const TAB_BUTTON_PX = 34;

/**
 * THE CHROME ROW WITH THE TABS AT THE SIDE: a tab, and one step above and
 * below it (26/11, the owner: the header's icons and the open project's tab
 * "do not have spacing between them and at the sides consistent on all 4
 * sides"). Everything that row holds is a tab or a tab button, 34: the
 * sidebar header's four, the title tab, the project's commands. The row was
 * the strip's 40, so they kept 3 above and below against 6 at the sides and
 * between them. 34 + 2 x ROW_INSET = 46, and the step is one number on all
 * four sides.
 *
 * With the strip on top the row stays {@link CHROME_BAR_H}: it holds the
 * strip's 28px tabs, which are already one step from every edge of it. The
 * native lights follow whichever row is under them (`setTrafficLightsRow` in
 * `lib/shell/window.ts`, `TRAFFIC_LIGHTS_ROW_PX` in the shell's `lib.rs`).
 */
export const CHROME_ROW_SIDE_PX = TAB_BUTTON_PX + 2 * ROW_INSET;

/**
 * The tab button's ink and ground. At rest, a closed tab: no ground, the
 * secondary ink, the rows' hover ground under the pointer. Active (its panel
 * or menu is open), an open tab: its resting ground with the edge that goes
 * with a ground, and the full ink.
 */
export function tabButton(active: boolean): string {
  return active
    ? `edge-lit ${RESTING_SURFACE} text-app-text`
    : `text-app-text-secondary ${SIDEBAR_HOVER} hover:text-app-text`;
}

/** A section's header: the column's one height with the mouse ({@link ROW_ONE}), a whole target under a finger. */
export const SECTION_H = 'h-11 md:h-8 coarse:h-11';

/**
 * The SHAPE of a section's header: a row's height, padding, gap and type. Its
 * ink and ground come from {@link sectionCard}, which knows if it is open.
 *
 * AS TALL AS A ROW, {@link SECTION_H} (25/11: "everything consistent, the
 * heights and spacings of the island triggers too, like the tabs and like the
 * user and Sistema buttons"). It used to sit between the two families, 28 with
 * the mouse like {@link CARD_H} and 44 with the finger, on the idea that a
 * header as tall as its rows does not read as a header. With the tabs at the
 * side the island headers and the column's rows face each other, and the owner
 * asked for one measure, the touch floor included (`coarse:`).
 *
 * No margin of its own: the island around it ({@link SECTION_ISLAND}) carries
 * the inset, so the header's box starts where the island starts, 6px off the
 * column like a row, and two closed sections stand a row's step apart.
 *
 * It lives here and not in `ProjectSidebar` because the headers are THREE in
 * TWO files (Git has its own inside `GitChanges`).
 */
export const SECTION_CARD =
  `group flex items-center ${ROW_GAP} ${ROW_PX} ${SECTION_H} ${TAB_LABEL_TYPE} ` +
  'rounded-lg transition-colors cursor-pointer select-none flex-shrink-0 overflow-hidden';

/**
 * A section's header with its state, read like a TAB in the column: open, the
 * full ink over the island's ground; closed, no ground at rest and the
 * secondary ink. Both take the rows' hover ground under the pointer, as every
 * tab does (`sidebarRowCard({ tab: 'closed' })`).
 */
export function sectionCard(open: boolean): string {
  return open
    ? `${SECTION_CARD} text-app-text ${SIDEBAR_HOVER}`
    : `${SECTION_CARD} text-app-text-secondary ${SIDEBAR_HOVER} hover:text-app-text`;
}

/** A row's own share of the column's gap, half above and half below. */
export const ROW_STEP = 'my-[3px]';
/** A whole-width row that is not a card: the same inset and step, as wide as the column less both insets. */
export const ROW_BOX = `mx-1.5 ${ROW_STEP} w-[calc(100%-12px)]`;

/**
 * A section of a project's column as an ISLAND (25/11: single islands, each
 * like a card of its own, not all in one sidebar). The SHAPE: off the column by
 * a row's inset, a row's step from the next one. Its ground comes from
 * {@link sectionIsland}.
 *
 * `rounded-xl` and not a row's `rounded-lg`: an open island is a panel that
 * holds rows, and its corner was approved on 25/11 (split-da-zero pins it).
 */
export const SECTION_ISLAND = 'rounded-xl overflow-hidden mx-1.5 my-[3px]';

/**
 * The island with its state. Open, it is the card: the open tabs' resting
 * ground and the edge that goes with a ground. Closed, it is only its header,
 * and a closed header has no ground (25/11: "if not active in some way, no
 * background, as the tabs should already do").
 */
export function sectionIsland(open: boolean): string {
  return open ? `${SECTION_ISLAND} edge-lit ${RESTING_FILL}` : SECTION_ISLAND;
}

/**
 * A PROJECT IN THE COLUMN, open or closed: one box that never changes shape
 * (card 61f9d054; 23/12: "open projects change their radius and should not"). A row's radius,
 * inset and step, not {@link SECTION_ISLAND}'s panel corner. Only its ground
 * comes and goes, on a layer under the rows, so it can fade with the fold.
 */
const ISLAND_BOX =
  'edge-lit isolate flex flex-col flex-shrink-0 rounded-lg overflow-hidden ' +
  'before:-z-10 before:bg-black/[0.05] dark:before:bg-white/[0.06] before:opacity-0 data-project-island:before:opacity-100 ';
export const PROJECT_ISLAND = `${ISLAND_BOX}mx-1.5 my-[3px]`;
/**
 * A folder open inside a folder: the same box on its parent's card, one step in
 * ({@link SIDEBAR_INDENT_STEP}), ending where the cards beside it end (`--row-base-end`).
 */
export const NESTED_ISLAND = `${ISLAND_BOX}ml-4 mr-(--row-base-end)`;
/** Indent added per nesting level for sidebar child rows (px). */
export const SIDEBAR_INDENT_STEP = 16;

/**
 * THE TWO RESERVED COLUMNS CLOSE ON THEIR RIGHT, by half a row gap.
 *
 * {@link ROW_GAP} is the air between the PIECES of a row, two things that have
 * to breathe. The leading columns are not two things: they are two RESERVED
 * boxes, and on the most numerous row family (a chat) they are both EMPTY.
 * Paying the full content gap around a box that holds nothing is how the first
 * letter of every label ended up 60px from the edge (card 14c086a5).
 *
 * Four and not zero: where the boxes DO draw something (a project shows its
 * chevron then its favicon) the two inks would come within 2px and read as one.
 * Four leaves 6px, since the glyph box already carries 2px of air per side.
 *
 * IT IS THE GAP THAT PAYS, NOT THE BOXES AND NOT THE INDENT: the boxes keep the
 * width cards 150ebafb and 018fd91f gave them, so the sidebar keeps ONE name
 * column, and {@link SIDEBAR_INDENT_STEP} is untouched, so the tree still reads
 * as a tree. Result pinned in px by {@link SIDEBAR_LABEL_GUTTER_MAX}.
 *
 * A negative margin and not a smaller `gap`: the gap belongs to the row's flex
 * container and would move the TRAILING side too, where the commands live and
 * where nobody complained.
 */
export const ROW_LEAD_TIGHTEN = '-mr-1';

/**
 * IL GLIFO IN TESTA A UNA RIGA — una misura sola, e uno slot che non balla.
 *
 * Era scritto a mano in quattro punti, e il numero scelto era il peggiore
 * possibile: 13. Lucide disegna dentro un riquadro da 24 con tratto 2, quindi a
 * 13px il tratto vale 1,083px — non cade su un pixel — mentre a 14 vale 1,167 e
 * a 12 esattamente 1. E in una riga alta 34 un glifo da 13 lascia (34−13)/2 =
 * 10,5px sopra e sotto: MEZZO pixel, contro i 10 esatti dei vicini che stanno
 * già a 14 (il progetto, il browser). Un glifo fuori asse di mezzo pixel
 * rispetto a quello sopra e a quello sotto è esattamente ciò che fa sembrare
 * storta una colonna senza che si riesca a dire perché.
 *
 * {@link ROW_GLYPH_SLOT} è l'altra metà: un contenitore di larghezza FISSA che
 * centra qualunque glifo ci finisca dentro. Senza, ogni riga faceva partire il
 * proprio nome da una x diversa — la board a 27px dal bordo della card, un
 * progetto a 48, una chat a 8 — cioè tre colonne per la stessa cosa. Con lo
 * slot, board, utility, terminali e browser condividono UNA colonna del nome, e
 * un glifo che cambia misura (l'icona di Claude contro quella di un terminale)
 * non la sposta.
 *
 * 18px e non 14: i due px di aria per lato tengono dentro anche i glifi che
 * lucide disegna più larghi dell'inchiostro nominale, senza toccare la colonna.
 *
 * AND ONLY THE ROWS THAT DRAW A GLYPH RESERVE IT. It was the opposite for a
 * while (card 018fd91f: every row kept the box, glyph or not, so the sidebar
 * held ONE name column), and the owner reversed it twice, each time with a
 * screenshot: on 29/08 for the chat row, on 03/09 (card 058ea722) for the
 * project row without a favicon and the pinned row. The empty box IS the air
 * complained about: "the name must sit at the minimum distance, and move only
 * when there is the icon". So the column is now two: the rows with a glyph
 * (board, utility, terminal, browser, a project with a favicon, a pinned tile
 * with an icon) share one x, and the rows without start
 * `ROW_GLYPH_SLOT` + gap to their left. `rowLeadGlyph.ts` holds the rule for
 * the project row; `tests/e2e/sidebar-name-column.spec.ts` measures both
 * columns in the real DOM.
 *
 * A chat still draws NO leading glyph, and that decision is untouched: the
 * marks (Claude / Codex) belong to real agent sessions, never to a chat.
 */
export const ROW_GLYPH = 14;
export const ROW_GLYPH_SLOT = `w-[18px] self-stretch shrink-0 flex items-center justify-center ${ROW_LEAD_TIGHTEN}`;

/**
 * HOW FAR THE FIRST LETTER OF A ROW SITS FROM THE EDGE OF THE COLUMN, in px, at
 * the FIRST level. A ceiling, not a measure: a row may come in under it.
 *
 * Reported on 28/08 (card 14c086a5): "a lot of space in the sidebar tabs, left
 * of the labels, for nothing". Measured before touching anything, in the live
 * DOM, with a Range rect over the text node: a round 60px, on the board row as
 * on a chat. The sum: inset 6, row padding 8, accordion box 12, ROW_GAP 8,
 * glyph box 18, ROW_GAP 8, and on a chat the two boxes are EMPTY.
 *
 * It is 52 now, the two gaps between the reserved columns being worth 4 instead
 * of 8 (see {@link ROW_LEAD_TIGHTEN}). What did NOT pay: the indent per depth
 * ({@link SIDEBAR_INDENT_STEP}, which is how the hierarchy is read), the row
 * height, `truncate-tight`, and the width of the boxes.
 *
 * `tests/e2e/sidebar-label-gutter.spec.ts` measures it in the real DOM, because
 * nothing about this distance can be decided by eye: the change is 8px.
 *
 * Since 03/09 (card 058ea722) it is the ceiling of the rows WITH a glyph only:
 * a row without one draws no glyph box any more and comes in at
 * {@link SIDEBAR_LABEL_GUTTER_BARE_MAX}.
 * @knipignore used by e2e specs, outside the production graph
 */
export const SIDEBAR_LABEL_GUTTER_MAX = 52;

/**
 * THE SAME DISTANCE ON A ROW WITHOUT A LEADING GLYPH: inset 6, row padding 8,
 * accordion box 12, and the gap after it (8 less the 4 of
 * {@link ROW_LEAD_TIGHTEN}) = 30. This is "the minimum" the owner asked for on
 * 03/09: the accordion, one gap, the name. What separates it from
 * {@link SIDEBAR_LABEL_GUTTER_MAX} is exactly one glyph box plus its gap,
 * which is the only thing allowed to move a name to the right.
 * @knipignore used by e2e specs, outside the production graph
 */
export const SIDEBAR_LABEL_GUTTER_BARE_MAX = 30;

/**
 * THE ACCORDION SLOT — one box for every chevron that opens a sidebar row.
 *
 * There were three of them, measured in the live DOM: the project row carried a
 * 20px box with a 14px glyph (ink starting 3px past the row inset), a chat row
 * with children a 16px box with a 12px glyph (2px past), a pinned tile a 12px
 * box. Three columns for the same control, in a list where the rows sit one on
 * top of the other and nothing else marks that column: the chevrons read as
 * misaligned without anyone being able to say by how much.
 *
 * The box is EXACTLY the glyph, so the ink starts at the row inset ({@link
 * ROW_PX}) and nothing pads the space before the accordion.
 *
 * AND EVERY ROW RESERVES IT, accordion or not. The rule used to be the
 * opposite ("a row without an accordion reserves nothing, its content starts at
 * the inset"), and it bought 20px less dead space at the price of TWO
 * alignments in one column: a chat without children began 12px of slot plus
 * 8px of {@link ROW_GAP} left of its sister with children, in a list whose rows
 * sit one on top of the other. A column is read down, not row by row: the
 * saved air is invisible, the broken alignment is not. So a row with no
 * chevron renders the same empty box, and everything after the accordion
 * column starts at the same pixel.
 *
 * 12 and not 14: lucide draws in a 24 box with stroke 2, so at 12 the stroke is
 * exactly 1px — the same reasoning as {@link ROW_GLYPH}, one size down because
 * a chevron is a control, not the subject of the row.
 *
 * `tap-expand-y` and not `tap-expand`: the 44x44 projection would reach 16px
 * into the label and swallow the tap that opens the row. Height only steals
 * nothing from the neighbours (see index.css).
 */
export const ROW_CHEVRON = 12;
/**
 * `self-stretch` is load-bearing, and it is what makes the RESERVED slot real.
 *
 * The empty branch renders `<span aria-hidden>` with no content, so a plain
 * flex item collapses to height 0 while keeping its 12px width. It is still
 * there, still reserving the column — but anything measuring "the row's first
 * VISIBLE child" skips it, because a zero-height box is not visible. Measured:
 * the accordion column read 18px on the Board row (its glyph) and 153px on a
 * chat (its whole name block), i.e. two alignments reported on a column that
 * was actually aligned.
 *
 * That is not only a test-visibility problem: a zero-height box is invisible to
 * hit-testing too, so the reserved slot could never take a click meant for it.
 * Stretching it to the row's height makes the slot occupy what it reserves.
 */
export const ROW_CHEVRON_SLOT_BARE = 'w-3 self-stretch shrink-0 flex items-center justify-center';
/**
 * The accordion box AS A LIST ROW USES IT: the box above, closed on its right
 * by {@link ROW_LEAD_TIGHTEN}, because in a list the box leads a column and not
 * a piece of content. A CENTRED tile takes {@link ROW_CHEVRON_SLOT_BARE}
 * instead: in grid form the pinned tile mirrors the trigger's weight on the
 * other side to keep the identity in the middle, and a box that closes on one
 * side only would push that centre off by 2px.
 */
export const ROW_CHEVRON_SLOT = `${ROW_CHEVRON_SLOT_BARE} ${ROW_LEAD_TIGHTEN}`;
/** The column of the arrow, for a row's icon: arrow or icon, the name after it starts at one x. */
export const ROW_LEAD_SLOT = `${ROW_CHEVRON_SLOT} [&>svg]:shrink-0`;
/**
 * The same slot as a button: a box of 24 with a mouse (WCAG target size) and of
 * 44 under a finger, while the flow keeps the 8px the slot takes and the arrow
 * keeps its x: under a finger the box starts at the row's own edge, past which
 * it would be cut, and the arrow stays where it was inside it. Above the name,
 * whose edge the box overlaps.
 */
export const ROW_CHEVRON_HIT = 'relative z-10 pointer-fine:w-6 pointer-fine:-ml-1.5 pointer-fine:-mr-2.5 pointer-coarse:w-11 pointer-coarse:pr-4 pointer-coarse:-ml-2 pointer-coarse:-mr-7';

/**
 * IL BOX DI UN COMANDO IN CODA A UNA RIGA — uno solo, per tutte le righe.
 *
 * Attilio, 07/08: «il tasto per poter spuntare una tab e chiuderla è troppo
 * piccolo e, fra l'altro, non è neanche allineato ai più che ci sono sui
 * progetti». Erano quattro misure diverse nello stesso binario, e si vedono
 * solo mettendo le righe una sopra l'altra — cioè come la sidebar si guarda:
 *   · chat, comando d'archivio su desktop          28px (`w-7 h-7`)
 *   · progetto, cerchio d'archivio e «+»           24px (`w-6 h-6`)
 *   · terminale e browser, cerchio di chiusura     24px, più `mr-1`
 *   · «+» della barra delle tab                    24px
 * Quattro colonne diverse a destra, e la più piccola era proprio quella del
 * gesto che CHIUDE una cosa.
 *
 * 28px sopra i 768px: quanto una tab della barra (`h-7`) e quanto la riga alta
 * 34 può contenere senza che l'`overflow-hidden` della card lo tagli. 36px
 * sotto senza dito; col dito, sotto i 768px, i 44 pieni delle linee guida iOS
 * (10/12: il box misurato, non solo l'area di `tap-expand-y`, è il bersaglio). Il glifo dentro resta piccolo: cresce il bersaglio, non
 * il disegno.
 *
 * VALE ANCHE NELLA BARRA DELLE TAB, e le due misure sono le stesse della tab
 * perché ora seguono lo STESSO breakpoint. C'è stato un giro in cui il comando
 * della barra era stato rimpicciolito a 28 fisso per far tornare l'aria
 * verticale: sbagliato due volte. Primo, «hai fatto i tasti più piccoli ma non
 * dovevi» (Attilio, 09/08) — il difetto era orizzontale. Secondo, i 2px di aria
 * misurati non venivano dal box ma da un DISACCORDO DI PREDICATO: la tab
 * decideva la propria altezza con `isTouch` (JS) e il comando col breakpoint
 * `md:` (larghezza), quindi in una finestra stretta SENZA touch — un desktop
 * ristretto, e la sonda di misura — la tab era 28 e il comando 36 nella stessa
 * riga. Adesso anche la tab è `h-9 md:h-7`: l'altezza è una domanda di LAYOUT e
 * la decide la larghezza, come dice `useMobile` («affordance touch → isTouch;
 * quante colonne → larghezza»). `isTouch` resta dove serve davvero: long-press,
 * drag nativo, comandi che l'hover nasconderebbe.
 */
export const ROW_ACTION_BOX = 'w-9 h-9 md:w-7 md:h-7 coarse:max-md:w-11 coarse:max-md:h-11';

/**
 * QUANTO IL COMANDO STA LONTANO DAL BORDO DELLA RIGA — ed è {@link ROW_INSET},
 * non il respiro verticale.
 *
 * Era `chromeRowInset(box)`: 2 col dito, 6 col mouse. Cioè sul telefono il «+»
 * e il tasto che riapre la colonna stavano DUE pixel dal bordo — incollati —
 * mentre la strip senza comando si ferma a 6 (`pl-1.5`/`pr-1.5`). Il bordo è
 * un fatto ORIZZONTALE e ha già il suo numero: quello con cui ogni riga della
 * colonna e ogni tab stanno lontane dal loro bordo. Il respiro verticale è
 * un'altra cosa e non si sceglie — lo lascia la riga.
 *
 * Le classi sono scritte PER ESTESO e non composte in un template: Tailwind
 * genera le utility leggendo i sorgenti come TESTO, quindi un
 * `right-[${n}px]` non produce nessuna regola e il bottone finirebbe
 * semplicemente a `right: 0`. L'aritmetica non resta però appesa a un commento
 * — la ricalcola `selectionStyles.test.ts`, che confronta questi letterali con
 * `ROW_INSET` e fallisce appena i due si separano.
 */
export const CHROME_ROW_ACTION_INSET = 'right-[6px]';
/**
 * DOVE SI FERMA LA STRIP: bordo + comando + un'aria uguale a quella del bordo.
 *
 * `ROW_INSET + box + ROW_INSET` — 6+36+6 = 48 col dito, 6+28+6 = 40 col mouse.
 * I tre pezzi ci sono tutti e nessuno è arrotondato: il comando sta 6 dal bordo
 * (CHROME_ROW_ACTION_INSET), occupa il suo box, e la tab si ferma altri 6 prima
 * di lui.
 *
 * Prima erano `box + chromeRowInset(box)` = 38 col dito e 34 col mouse, cioè il
 * VERTICALE riusato come orizzontale: la strip finiva ESATTAMENTE sul bordo
 * della scatola del comando, zero aria fra la tab e il bottone. «Il + e apri
 * sidebar … senza aria giusta rispetto ai bordi e alle tab» (Attilio, 09/08):
 * i due difetti erano questi due, e sono lo stesso errore preso da due lati.
 *
 * La riserva cambia col breakpoint perché il box cambia col breakpoint
 * ({@link ROW_ACTION_BOX}: `w-9` sotto i 768px, `md:w-7` sopra), e ha quindi la
 * forma `base + md:`. Letterali per la ragione di sempre — Tailwind legge il
 * sorgente come testo — e ricalcolati da `selectionStyles.test.ts`, che li
 * confronta con `ROW_ACTION_BOX_PX` e `ROW_INSET`.
 */
export const CHROME_ROW_ACTION_RESERVE = 'pr-[48px] md:pr-[40px]';
/**
 * LO STESSO SPAZIO, SPECCHIATO — e prima non lo era.
 *
 * In testa alla strip sta il comando che riapre la colonna, in coda il «+»:
 * due bottoni gemelli, stesso box e stesso incasso (`CHROME_ROW_ACTION_INSET`
 * e il suo gemello sinistro lo dicono già). La riserva però era scritta con due
 * grammatiche diverse: a destra questa costante, che segue il box; a sinistra
 * un `paddingLeft: 30` inline in PaneTabBar — un numero fisso, uguale sui due
 * breakpoint, che non seguiva niente.
 *
 * Misurato a schermo: strip `padding-left: 30px` contro `padding-right: 34px`
 * col mouse, e 30 contro 38 col dito. Cioè la prima tab stava 4px (desktop) e
 * 8px (touch) più vicina al suo comando di quanto l'ultima stesse al «+» —
 * «dovrebbero avere aria intorno uguale, anche rispetto alle tab a inizio e
 * fine scroll» (Attilio, 09/08).
 *
 * Letterali per la stessa ragione dell'altra: Tailwind legge il sorgente come
 * testo. E come l'altra, `selectionStyles.test.ts` ricalcola i due numeri dal
 * box e dall'incasso, così non possono più separarsi in silenzio.
 *
 * Under a finger the box grows to 44 ({@link ROW_ACTION_BOX}): 48 put the
 * phone's title 2px under the button that opens the column (23/12).
 */
export const CHROME_ROW_ACTION_RESERVE_LEFT = 'pl-[48px] md:pl-[40px] coarse:max-md:pl-[56px]';
/**
 * The same room on the title row, where the command that reopens the column
 * is a tab button ({@link TAB_BUTTON}: 44 with the finger, 34 with the mouse)
 * like the title tab beside it: ROW_INSET + box + ROW_INSET, 56 and 46.
 * `selectionStyles.test.ts` recomputes both from the box.
 */
export const CHROME_ROW_TAB_RESERVE_LEFT = 'pl-[56px] md:pl-[46px]';

/**
 * LA RIGA DELLE TAB, UNA VOLTA SOLA — e ora che è un vetro conta il doppio.
 *
 * Era la stessa stringa ricopiata in cinque punti (quattro rami di
 * `GroupLayout`, uno in `StandaloneChatGroup`). Finché era «una riga con un
 * filo sotto» la copia costava poco; adesso porta anche il posizionamento
 * `absolute` di `.pane-chrome-bar`, e un ramo che se lo scorda non è una
 * differenza estetica: è una barra che torna dentro il flusso e spinge giù la
 * pane di 40px mentre le sorelle no.
 *
 * Chi la monta deve fare DUE cose, e nessuna delle due è opzionale:
 *  1. dare `relative` alla card che la contiene (senza, la barra si ancora al
 *     primo antenato posizionato, che è un'altra cella);
 *  2. dichiarare {@link CHROME_BAR_H_VAR} sulla stessa card — da lì la leggono
 *     sia il rientro delle pane che NON passano sotto (`paneCellTopInset`) sia
 *     il varco in cima alla conversazione (l'`Header` di Virtuoso).
 */
export const CHROME_BAR = 'pane-chrome-bar chrome-glass flex items-center h-11 md:h-10 flex-shrink-0 overflow-hidden min-w-0';

/** L'altezza della riga di chrome come variabile CSS, da mettere sulla card che
 *  possiede la barra. `h-10` = 40, sotto i 768px {@link CHROME_BAR_PHONE_H} = 44 (`h-11`: i TAB_BUTTON da
 *  44 uscivano di 2px); {@link CHROME_ROW_CONTENT_H} è lo stesso numero: li lega `selectionStyles.test.ts`. */
export const CHROME_BAR_H = 40;
export const CHROME_BAR_PHONE_H = 44;
export const CHROME_BAR_H_VAR = { '--chrome-bar-h': 'var(--chrome-row-h)' } as CSSProperties;
/**
 * The phone's title row (MOBILE-CHROME-15): the same 44 plus the status bar,
 * which the bar takes in. The cell starts at the top of the glass, so what
 * scrolls goes on behind the clock under the one veil the bar has. The height
 * and the variable go together, as everywhere else in this family.
 */
export const CHROME_BAR_PHONE = 'pane-chrome-bar chrome-glass flex items-center h-(--chrome-bar-h) pt-(--sat) flex-shrink-0 overflow-hidden min-w-0';
export const CHROME_BAR_PHONE_STYLE = { '--chrome-bar-h': 'calc(var(--chrome-row-h) + var(--sat, 0px))' } as CSSProperties;
/**
 * The same row with the tabs at the side ({@link CHROME_ROW_SIDE_PX}): 46. Only
 * the title row of a desktop cell wears it, a branch that never renders below
 * the layout's 768 (`useLayoutMobile`, a width and not a finger: a touch tablet
 * at 900 gets the desktop layout, and this row with it), so its variable can be
 * written inline like the strip's. The `md:` restates that 768 in CSS for the
 * frame between a resize and the flag catching up.
 */
export const CHROME_BAR_SIDE =
  'pane-chrome-bar chrome-glass flex items-center h-11 md:h-[46px] flex-shrink-0 overflow-hidden min-w-0';
export const CHROME_BAR_SIDE_STYLE = { '--chrome-bar-h': `${CHROME_ROW_SIDE_PX}px` } as CSSProperties;
/** The desktop chrome row for where the tabs are: the strip's, or the side's. */
export function chromeRowPx(strip: boolean): number {
  return strip ? CHROME_BAR_H : CHROME_ROW_SIDE_PX;
}
/** The row the native traffic lights centre on, the height the client sends
 *  the shell: the phone layout's 44 (a narrow window), otherwise the desktop
 *  row of the tabs' placement. */
export function trafficLightsRowPx(phone: boolean, strip: boolean): number {
  return phone ? CHROME_BAR_PHONE_H : chromeRowPx(strip);
}
export const CHROME_BAR_SUB =
  'pane-chrome-bar chrome-glass flex items-center h-11 md:h-[34px] flex-shrink-0 overflow-hidden min-w-0';
/** La variabile, per la card che possiede una barra subordinata. Va al POSTO di
 *  {@link CHROME_BAR_H_VAR}: uno stile in linea batte la classe, quindi i due
 *  insieme lascerebbero la riga a 40 con l'inchiostro appeso in cima. */
export const CHROME_BAR_SUB_H_CLASS = '[--chrome-bar-h:44px] md:[--chrome-bar-h:34px]';

/**
 * LA BARRA È GIÀ STATA SCAVALCATA: da qui in giù non va più riservata.
 *
 * `--chrome-bar-h` esiste perché `.pane-chrome-bar` è ASSOLUTA — non occupa
 * spazio nel flusso — quindi chi le sta sotto deve farsi il posto da sé: le
 * celle col rientro (`paneCellTopInset`) e la conversazione col varco in cima.
 * Un solo numero, due lettori.
 *
 * Poi è arrivato un terzo elemento IN MEZZO: la riga dei comandi del progetto,
 * che sta nel flusso e si scavalca la barra da sola con `mt-[var(--chrome-bar-h)]`.
 * Da quel momento i lettori erano tre e il conto si faceva DUE volte — la riga
 * scendeva di 34, e la cella sotto di lei ne aggiungeva altri 34 per una barra
 * che non aveva più niente sopra la testa.
 *
 * MISURATO sulla finestra vera, in scuro, a 1720×1410: fra la fine dei tre
 * comandi (y=105) e il primo pixel di contenuto (y=144) c'erano TRENTOTTO pixel
 * di niente. «C'era però una riga extra a caso» (Attilio, 10/08): non era una
 * riga, era la stessa barra contata due volte.
 *
 * La regola è quindi: chi ha già scavalcato la barra la AZZERA per ciò che ha
 * sotto. Vale per entrambi i lettori insieme, ed è giusto che li spenga
 * entrambi — se fra la barra e la chat c'è una riga, la chat non passa più sotto
 * la barra e nemmeno il suo varco serve.
 */
export const CHROME_BAR_CONSUMED = '[--chrome-bar-h:0px]';

/**
 * Il diametro DISEGNATO del cerchio «fatto / chiudi» (`PendingActionRing`).
 * Era 14 dentro un box da 24: un pallino. A 16 dentro {@link ROW_ACTION_BOX}
 * resta un anello sottile con la sua aria attorno, e si vede cosa si sta per
 * toccare.
 */
export const ROW_ACTION_GLYPH = 16;

/**
 * IL COMANDO IN CODA — le tre classi che lo mettono d'accordo ovunque.
 *
 * La meccanica, col perché e i numeri, sta accanto alle regole in `index.css`
 * (cerca `.row-actions`): là c'è anche la ragione per cui col dito il comando
 * torna in fila invece di sovrapporsi. Qui c'è solo il contratto d'uso, che è
 * di tre pezzi e non ne ammette due:
 *
 *  1. {@link ROW_CARD} sulla riga/tab/tessera. Vuole `relative` — `sidebarRowCard`
 *     e la tab lo portano già.
 *  2. {@link ROW_TRAIL} sul contenitore dei segnali quieti in coda (ora, pin,
 *     finestra, badge). NON ci va lo spinner: fermare un turno e chiudere la tab
 *     sono due azioni diverse nello stesso istante, e sbiadire la prima per
 *     mostrare la seconda toglierebbe l'unico modo di fermare un turno vivo dalla
 *     colonna.
 *  3. {@link ROW_ACTIONS} sul BINARIO dei comandi, ULTIMO nel DOM. L'ordine conta
 *     solo dove il binario resta nel flusso (senza hover), ma sbagliarlo là lo
 *     manderebbe in mezzo ai segnali — cioè esattamente il difetto da cui
 *     veniamo.
 *
 * È un binario e non un tasto perché alcune righe hanno DUE comandi: quella di
 * progetto porta il «+» accanto al cerchio. Dentro, l'ordine è fisso e finisce
 * sempre allo stesso modo — «il tasto di chiusura deve essere sempre a fine
 * tab» (Attilio, 09/08) vuol dire ULTIMO, non «da solo». Un comando nuovo entra
 * PRIMA del cerchio, mai dopo.
 */
export const ROW_CARD = 'row-card';
/**
 * A ROW WITH QUESTIONS GIVES ITS NAME THE ROOM. Under 300px (the column at its
 * usual width) the name, the questions' chip and the other chips do not fit
 * together: the questions stay whole and the others step back. Asked of the
 * row's own width, so a deeper row or a dragged column answers by itself.
 */
export const ROW_WIDTH_SCOPE = '@container/row';
export const WIDE_ROW_ONLY = 'hidden @min-[300px]/row:contents';
/** What a grid tile of the pinned shows only once it has room for it beside its icon. */
export const WIDE_TILE_ONLY = 'hidden @min-[76px]/tile:flex';
export const ROW_TRAIL = 'row-trail';
export const ROW_ACTIONS = 'row-actions';

/**
 * ARCHIVIATO È FATTO, ED È UNO STATO SOLO.
 *
 * Attilio, 09/08: «assicurandoci ci sia solo uno stato che è archiviato/fatto,
 * ma non icona archivia — sempre pallino — e comunque gestito poi dai relativi
 * dropdown».
 *
 * Erano tre vocabolari per la stessa cosa, misurati sulle 14 superfici:
 *  · la riga chat: glifo `Archive` in testa + `opacity-60` + un `ArchiveRestore`
 *    in coda, e i primi due su un predicato (`isArchived`, prop) diverso dal
 *    terzo (`topic.archived`) — se i due divergono la riga si dipinge da
 *    archiviata e in coda ti offre «Archivia»;
 *  · la riga di progetto: nessun glifo, solo il nome più tenue;
 *  · la tessera fissata: NIENTE, in nessuna forma.
 * E in mezzo, il cerchio di `PendingActionRing` — che il suo stesso file
 * dichiara essere «sempre semanticamente *completa questa cosa*, che sia la
 * chiusura di una tab o l'archiviazione di un topic» — usato già da quattro
 * superfici su sette. Il pallino non è una scelta nuova: è la maggioranza, e le
 * icone d'archivio erano la minoranza rimasta indietro.
 *
 * Il vocabolario, adesso, è uno e ha due parole:
 *   ○  cerchio vuoto  → aperto. Un clic archivia (con i 3 s per ripensarci).
 *   ◉  cerchio pieno + spunta → archiviato/fatto. Un clic ripristina.
 * Nessun `Archive`, nessun `ArchiveRestore` DENTRO UNA RIGA. I due glifi restano
 * legittimi nei MENU, dove un'icona accompagna un'etichetta scritta e non deve
 * portare da sola il peso di dire uno stato.
 * One exception, as a COMMAND and not as a state (the owner, 10/12): a closed
 * row has no circle, and while Shift is held it shows the `Archive` glyph that
 * archives it.
 *
 * Questa costante è il terzo segnale, quello che vale per la riga intera: il
 * tono. Sta qui e non scritto a mano perché era scritto a mano in un posto solo
 * — e le altre superfici, semplicemente, non lo dicevano.
 */
export const ARCHIVED_ROW = 'opacity-60';

/**
 * LA RIGA DI UN ALBERO DENSO — la forma della card senza il suo ritmo.
 *
 * «Rivediamo tutte le cose residue come hover a righe invece che a card come
 * design system, es. sotto gli accordion Processi, Git, File» (Attilio, 10/08).
 * Erano le ULTIME tre superfici fuori dalla grammatica: righe a tutta larghezza,
 * incasso ZERO, hover dipinto da bordo a bordo. Sotto un'intestazione che è una
 * card rientrata, un hover full-bleed si legge come una fascia — cioè
 * esattamente ciò che questo file esiste per togliere.
 *
 * Prende della card DUE cose su tre:
 *  · l'INCASSO (`mx-1.5` = {@link ROW_INSET}) e il RAGGIO, che sono ciò che fa
 *    leggere il rialzo come una superficie invece che come una banda;
 *  · l'hover in ALPHA ({@link SIDEBAR_HOVER}) invece di `hover:bg-app-hover`.
 *    Quest'ultimo è un opaco tarato su `--bg-surface`, e la colonna di progetto
 *    è `--chrome-bg`: un gradino sotto. In tema chiaro l'opaco SCHIARISCE dove
 *    la selezione SCURISCE — due stati della stessa riga in direzioni opposte.
 *    È la stessa correzione già scritta per le righe della colonna principale.
 *
 * E NON prende il passo verticale (`my-[3px]`), che è la terza. Un albero di
 * file ha centinaia di righe: sei pixel fra l'una e l'altra lo renderebbero
 * lungo il doppio, e la densità lì è una funzione, non una svista. La card è la
 * FORMA, non l'interlinea — e il passo di una lista di card e quello di un
 * albero rispondono a due domande diverse.
 */
export const TREE_ROW_CARD = `mx-1.5 rounded-md transition-colors ${SIDEBAR_HOVER}`;

/**
 * Shared "card" styling for EVERY sidebar row (topics, terminals, browsers,
 * project folders) so the sidebar reads as a column of tab-like cards — the
 * same visual language as the tab bar — instead of a flat list separated by
 * hairline dividers. Deliberately NO border: between stacked rows a border's
 * top+bottom hairlines read as dividing LINES, the exact thing we're removing.
 * A filled, inset, rounded surface is what makes each row a self-contained card.
 *
 * Pass the row's selection state; returns the full set of state classes. Each
 * caller keeps its own height / padding-left (depth indent) / content.
 */
export function sidebarRowCard(
  { focused, open, attention, tab, inline }:
  { focused?: boolean; open?: boolean; attention?: AttentionTier | null;
    /** A card laid in a ROW of cards (the nav row): the row owns the inset and the gap, so no margin here. */
    inline?: boolean;
    /**
     * A top-level row that stands for a TAB, and whether that tab is open.
     *
     * Open: the resting fill of a pinned tile (`RESTING_SURFACE`) at every
     * width, so an open tab reads the same in the column, pinned or not.
     * Closed: no fill at any width, the phone included, so a glance tells the
     * open tabs from the closed rows waiting to be archived (asked on 24/11:
     * open tabs wear the background of the pinned ones). Absent on rows that
     * are not tabs (sections, nested rows): they keep the rules below.
     */
    tab?: 'open' | 'closed' },
): string {
  // Card SHAPE (rounded, inset, spaced) is always on; the FILL follows the
  // color system — background only when selected (SELECTED_SURFACE), needing you
  // (attention fill) or on hover. At rest the card is transparent, so the sidebar
  // stays calm and only the current/hovered/needy row reads as a filled tab.
  // Horizontal inset (mx-1.5 = 6px = ROW_INSET) keeps the card off the
  // sidebar edges by the SAME amount as a tab's top/bottom gap in the tab bar
  // ((40 − 28)/2), so the side gap reads identical to the vertical one. Il passo
  // FRA due card è {@link COLUMN_GAP}, mezzo per ciascuna (`my-[3px]`), ed è lo
  // stesso della barra delle tab: là lo scrive {@link TAB_GAP_CLASS}.
  //
  // Qui c'era scritto il contrario — «il ritmo verticale segue il passo stretto
  // della tabbar, gap-0.5 = 2px» — ed è rimasto vero per un giorno: il passo
  // verticale è salito a sei, quello orizzontale no, e la stessa card in fila
  // respirava un terzo di quanto respira impilata. Adesso il numero è uno solo.
  //
  // NO GROUND AT REST, AT ANY WIDTH (25/11: "if not active in some way, no
  // background, as the tabs should already do"). Below 768px the rows that
  // are not tabs (Board, Automazioni, Agenti, Sistema, section headers) used
  // to carry the pinned tiles' resting fill, measured on 18/08 to tell the
  // cards apart once page and chrome are one surface. Since 24/11 a ground
  // says "open": a closed tab has none on the phone too, and a Board row with
  // one read as an open tab beside closed ones. The pinned tiles keep theirs.
  const base = `${inline ? '' : 'mx-1.5 my-[3px] '}rounded-lg overflow-hidden transition-colors duration-instant relative`;
  // `attention` is for the kit's shell (`ui/shell`) alone. The rows of the column pass none: what a row wants is said
  // by its end (`RowEnd`), a sign and, for «needs you», a breath of amber. Their ground says open and selected only.
  // `edge-lit` SOLO quando la card ha un fondo. Il bordo riflesso (index.css)
  // disegna la forma della superficie: su una riga a riposo — che è
  // trasparente — disegnerebbe un rettangolo attorno a ogni riga dell'albero,
  // cioè esattamente le linee divisorie che questo file esiste per togliere.
  // Con un fill sotto, invece, è la stessa card della tab selezionata.
  if (attention) return `${base} edge-lit ${attentionSurface(attention)}`;
  if (focused) return `${base} edge-lit ${SELECTED_SURFACE}`;
  // `open-tab-row` is the handle of the lighter ground a chat takes inside a project's card (index.css).
  if (tab === 'open') return `${base} open-tab-row edge-lit ${RESTING_SURFACE} text-app-text`;
  // A closed row has no ground at rest and the same hover ground as every
  // other tab (25/11, the owner: "shouldn't the hover background appear for
  // all of them?"). It had none, the pointer included, for two reasons that
  // are now handled where they happen instead of by a missing hover:
  //  - the row that a click just closed stays under the pointer, and with a
  //    ground it looked as if the close did nothing: `hoverQuiet.ts` marks it
  //    `data-hover-quiet` until the pointer leaves it;
  //  - WKWebView keeps a hover on after the pointer leaves the window: the
  //    closed rows' hover ground waits for the pointer to be in the window
  //    (`html[data-pointer-away]` in index.css).
  // `closed-tab-row` is the handle of those two rules, on this branch only: a
  // closed row with an attention fill returned above, and its fill is a
  // signal, not a hover ground, so nothing may cancel it.
  if (tab === 'closed') return `${base} closed-tab-row text-app-text-secondary ${SIDEBAR_HOVER} hover:text-app-text`;
  if (open) return `${base} text-app-text ${SIDEBAR_HOVER}`;
  return `${base} text-app-text-secondary ${SIDEBAR_HOVER} hover:text-app-text`;
}

/**
 * THE NAV ROW: Automazioni, Agenti and Board side by side on ONE line (card
 * 0b363072, 11/12: "three equal targets, at least 44px, gap 6px, icon plus a
 * short label, never wrapping at 402"). The row keeps a card's inset and step;
 * each tile is the phone bottom bar's shape, glyph over label, so the label
 * fits a third of a 256px column without being cut. `@container`: below 210px of row a tile has
 * 52px, too few for «Automazioni», so the tiles go icon-only, named by `aria-label` and title (LAYOUT-01). */
export const NAV_ROW = 'nav-row @container grid grid-flow-col auto-cols-fr flex-shrink-0 gap-1.5 mx-1.5 my-[3px]';
// Glyph, figures and name on one line; three tiles in the row go back to the glyph over the name (index.css).
export const NAV_TILE = 'nav-tile flex flex-1 min-w-0 items-center justify-center gap-1.5 min-h-11 md:min-h-8 coarse:min-h-11 px-1 leading-none select-none';
// The desktop tile is a third of a 250px column: at the row's 13px «Automazioni» ran past both edges (card 76c69af7), so it drops to the small type.
export const NAV_TILE_LABEL = 'hidden @[210px]:block whitespace-nowrap text-body-lg md:text-mini font-medium leading-5';
// A tile's figures sit on the glyph's line, one pill shape, beside it and never over it. They follow the glyph in one
// group, what asks for you first, then what runs (a figure on each side did not read as one thing), at every width.
export const NAV_TILE_GLYPH = 'nav-tile-glyph relative flex items-center gap-1';
export const NAV_TILE_FIGURES = 'nav-tile-figures flex gap-0.5 empty:hidden';
export const NAV_TILE_BADGE = 'nav-tile-badge';
export const NAV_TILE_SIDE = 'nav-tile-side order-1';
export const NAV_TILE_COUNT = 'inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-mini font-semibold leading-4 tabular-nums';

/** A tree row's left margin. The base is a variable: inside a project's card it is one step back, so the card's
 *  first level starts on the project name's column, with no empty gutter (card 76c69af7). */
export const rowIndent = (depth: number): string => `calc(var(--row-base, ${ROW_INSET}px) + ${depth * SIDEBAR_INDENT_STEP}px)`;

/** The phone bottom bar's one step: between its buttons, from the glass edge,
 *  and around the notice cards that float right above it. */
export const MOBILE_BAR_STEP = 6;
