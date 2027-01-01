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
import { ROW_INSET } from './chromeRowStyles';
import { TAB_LABEL_TYPE } from './tabLabelStyles';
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

/** In front of a group without the focus: its fill says so. Its name keeps the full ink, as at rest: dimmer than the
 *  tabs beside it, the one in front read as the one put away. */
export const TAB_SELECTED_SURFACE_SOFT =
  'bg-[var(--tab-bg-soft)] text-app-text';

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
// The rest of the grammar, one module per subject; importers keep this door.
export * from './chromeRowStyles';
export * from './mobileChromeStyles';
export * from './rowLeadStyles';
export * from './tabLabelStyles';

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
 * A row's radius, like the projects of the main column: one corner for every
 * card of a column (31/12). It was a step rounder, and the two columns side by
 * side read as two styles.
 */
export const SECTION_ISLAND = 'rounded-lg overflow-hidden mx-1.5 my-[3px]';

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
 * inset and step, as {@link SECTION_ISLAND}'s. Only its ground
 * comes and goes, on a layer under the rows, so it can fade with the fold.
 */
const ISLAND_BOX =
  'edge-lit isolate flex flex-col flex-shrink-0 rounded-lg overflow-hidden ' +
  'before:-z-10 before:bg-black/[0.05] dark:before:bg-white/[0.06] before:opacity-0 data-project-island:before:opacity-100 ';
export const PROJECT_ISLAND = `${ISLAND_BOX}mx-1.5 my-[3px]`;
/**
 * A folder open inside a folder: the same box on its parent's card, one step in
 * ({@link SIDEBAR_INDENT_STEP}), ending where the cards beside it end (`--row-base-end`).
 * Open, it stands a row's gap off the card above: two coloured grounds must not touch.
 */
export const NESTED_ISLAND = `${ISLAND_BOX}ml-4 mr-(--row-base-end) data-project-island:mt-(--row-gap)`;
/** Indent added per nesting level for sidebar child rows (px). */
export const SIDEBAR_INDENT_STEP = 16;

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
