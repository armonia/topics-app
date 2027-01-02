import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { CircleAlert, CircleUser, LayoutGrid, Rows3, Search, SquareKanban, type LucideIcon } from 'lucide-react';
import { getPaneConfig } from '@/state/pane/adapters/paneConfig';
import { useMobile } from '@/hooks/useMobile';
import { useOnScreenKeyboard } from '@/lib/onScreenKeyboard';
import { formaFila, raggioSchermo, type FormaScatola } from '@/lib/safeAreaArc';
import { BAR_FACE_CLASS, BAR_GLYPH, BAR_LABEL_TOP, MOBILE_BAR_STEP, RAISED_CONTROL } from '@/lib/selectionStyles';
import { NotificationBadge } from '@/components/Shared/NotificationBadge';
import { useInboxBadge } from './Inbox';
import { useT } from '@/hooks/useT';
import { iniziali, useProfileIdentity } from './useProfileIdentity';
import { useLoadSampler } from '@/hooks/useLoadSampler';

/**
 * LE CINQUE PORTE, IN FONDO ALLO SCHERMO — cerca · aggiungi · board · in attesa · profilo.
 *
 * ── PERCHÉ IN BASSO, E PERCHÉ COSÌ POCHE ───────────────────────────────────
 * In alto ci sta poco e ci arriva peggio il pollice: la chrome del telefono
 * tiene lassù il menu «Topics» e la campanella, e porta quaggiù i gesti che si
 * ripetono. Cinque, non otto: la fila non è un cassetto di scorciatoie, è
 * l'elenco delle stanze da cui si riparte.
 *
 * ── THE FIFTH DOOR IS THE PHONE'S ⌘J (CHAT-WAIT-04) ──────────────────────
 * With ten agent chats open the most frequent question is «where are they
 * waiting for me?», and on a phone there was no key to ask it. The door takes
 * the same step as ⌘J (it announces `NEXT_WAITING_EVENT`, the sidebar answers)
 * and carries the length of the same queue as its number, so the number and
 * the targets cannot disagree. At zero it stays in place, ENABLED: a door
 * that came and went would move the other four under the thumb, and a door
 * that stays dead is a gesture that answers nothing (mobile-chrome-feedback
 * A5) — with an empty queue whoever mounts it lands on the Inbox's Now
 * instead. It keeps its raised ground at rest either way, because a slab
 * without one reads as a gap in the row.
 *
 * ── L'ULTIMA PORTA È IL PROFILO, E PRIMA NON ERA UNA PORTA ───────────────
 * Stava dentro il menu «Topics», cioè dietro un gesto che nessuno fa per
 * cercare il proprio account (chi usa la app, 14/08: «il tasto del profilo, togliendolo
 * dal menu di Topics»). Qui è una faccia, che è il modo in cui un account si
 * riconosce a colpo d'occhio. Non è una copia della voce del menu: quella voce
 * non c'è più, altrimenti sarebbero due porte per la stessa stanza.
 *
 * E porta a una TAB, non a una modale: la pane Profilo (`__profile__`), come
 * Dashboard e Board. Prima apriva Impostazioni → Profilo, cioè un pannello
 * sopra la app da richiudere per tornare a lavorare — le statistiche sono
 * qualcosa che si va a guardare, e una cosa che si guarda vuole una tab. La
 * sezione in Impostazioni resta dov'era, per chi la cerca lì.
 *
 * ── IL «BOARD» È UN INTERRUTTORE, NON UN LINK ──────────────────────────────
 * Premuto porta alla Kanban; premuto di nuovo torna alla LISTA — cioè alla
 * colonna dei topic, che sul telefono è a schermo intero ed è dove stanno le
 * tab aperte. Serve anche a una cosa che prima non si poteva fare affatto: «non
 * vedo la possibilità di aprire la Kanban, non vedo il tasto» (chi usa la app, da
 * PWA). Un link solo-andata avrebbe risposto a metà della frase.
 *
 * ── THE ROW HAS NO BAR UNDER IT, AND THE BUTTONS GO ALL THE WAY DOWN ───────
 * Asked from a phone (card 1e015ad6): "I would like every button of the bottom
 * bar to reach the bottom, to have the full height of the bar, for the bar to
 * have no background, and for the first and the last to follow the edge of the
 * safe area". Three sentences, one shape.
 *
 * So the strip paints NOTHING: no ground, no top hairline. What you see is five
 * slabs, each of them the full height of the strip, each reaching the bottom
 * edge of the screen - the safe-area band included, which used to be an empty
 * margin under them. The band is not a place buttons must stay out of: under it
 * there is glass, and the only thing that lives there is the home indicator,
 * which draws itself over whatever is below.
 *
 * ── THE GLYPH SITS IN THE CENTRE OF THE BUTTON, THE WORD HANGS UNDER IT ───
 * Glyph and word used to sit in the top 44 of the slab with empty surface
 * below: with the home indicator the slab is 78 tall and the glyph sat 23px
 * above its centre (measured 01/10; 15 for the two ends, which the arc lifted).
 * Now the CENTRE OF THE GLYPH is the centre of the button on both axes, the
 * same for all five; the word is out of flow (`position: absolute`,
 * `BAR_LABEL_TOP`) and hangs under the glyph without moving it, because a word
 * in flow would lift it by half a word. To leave it room without a band too
 * (square screen) the slab never goes below `MIN_HEIGHT`.
 *
 * ── LA FILA SEGUE LA CURVA DEL TELEFONO ───────────────────────────────────
 * Il primo e l'ultimo tasto stanno a un PASSO dal bordo, come fra loro (dal
 * 08/12; prima stavano a filo), e il loro angolo basso esterno è tondo e
 * concentrico a quello del vetro.
 * On a portrait iPhone (slab 78×73, radius 55) the concentric radius fits
 * whole and no button has to rise: all five have the SAME height and the same
 * bottom edge, and the curve lives in the corner radius, not in a step (asked
 * 01/10: «il primo e l'ultimo non hanno l'altezza corretta»). Where a slab is
 * too short to carry the whole radius the residual lift is still there, and it
 * is the only exception. The maths, and why the radius is estimated from the
 * band, all live in `lib/safeAreaArc.ts`.
 * Su uno schermo squadrato il raggio è zero e la fila torna dritta da sé:
 * nessun ramo dedicato.
 *
 * ── E RIEMPIONO TUTTA LA LARGHEZZA ─────────────────────────────────────────
 * Cinque tasti `flex-1`, sei pixel fra l'uno e l'altro e ai due lati. Prima
 * erano quattro scatole da 64 minimi spinte agli angoli da uno `justify-
 * between`: fra una e l'altra restavano trenta pixel di barra che sembravano
 * premibili e non lo erano, ed è il modo più comune di sbagliare il bersaglio
 * su un telefono. Adesso ogni pixel della fila appartiene a un tasto.
 *
 * ── L'ALTEZZA LA PUBBLICA LA BARRA, NON LA RICALCOLA CHI LE STA SOPRA ──────
 * `--mobile-chrome-h` sul documento: la barra si misura e la scrive, la radice
 * dell'app e il cassetto la leggono come `paddingBottom`. Due conti separati
 * per la stessa altezza sono due conti che prima o poi divergono — e il primo a
 * divergere sarebbe proprio quello con l'arco dentro.
 *
 * ── CON LA TASTIERA APERTA NON C'È ─────────────────────────────────────────
 * Sparisce, e con lei la banda riservata: una fila di comandi sopra la tastiera
 * ruba righe al testo che si sta scrivendo, ed è il momento in cui nessuna
 * delle cinque porte serve.
 *
 * ── NOR INSIDE A CHAT (MOBILE-CHROME-17) ───────────────────────────────────
 * Since 30/12. A chat
 * is for reading and writing, and the row took 84 px from both: with a chat in
 * front and the drawer closed it leaves the way it leaves for the keyboard, and
 * the field takes its place. The doors are one tap away, on the button that
 * opens the drawer, which also carries the bell's number while the row is off.
 */

/** L'altezza pubblicata: la leggono la radice dell'app e il cassetto. */
export const MOBILE_CHROME_H_VAR = '--mobile-chrome-h';

/** Il passo fra un tasto e il suo vicino, e fra i due estremi e il bordo
 *  dello schermo: un numero solo per tutta l'aria orizzontale della fila. */
const PASSO = MOBILE_BAR_STEP;
/** Aria sopra le scatole, dentro la barra. */
const SOPRA = 6;
/** The finger target: 44 tall. The slab is this plus the safe-area band. */
const ALTEZZA = 44;
/** The slab never goes below this: the glyph is CENTRED, and the word hangs
 *  under it, so a square screen (no band) needs room below the middle for it. */
const MIN_HEIGHT = 58;
/** The waiting door never goes narrower: «Da guardare», the longest word of the row, is 66 wide on an iPhone, and an
 *  equal fifth is 68 at 375 and 65 at 360. The short words beside it give the room; the step between buttons stays.
 *  The same for both of its words, or the whole row would move when the last stopped chat is answered. */
const WAITING_DOOR_MIN = 72;
/** The row's own height before it is drawn, or while a chat has it off. */
export const MOBILE_BAR_HEIGHT = `calc(${SOPRA}px + max(${MIN_HEIGHT + PASSO}px, ${ALTEZZA}px + var(--sab, 0px)))`;
/** Il raggio che ha un tasto quando l'arco non lo tocca — `rounded-xl`. */
const RADIUS_STANDARD = 12;

/** The board's glyph comes from `PANE_CONFIG`, as for the sidebar row and the
 *  tab bar, but in its BOXED form: the row draws every door with the same ink
 *  square (`BAR_GLYPH`), and the bare three bars read smaller than the rest. */
const BOXED: Record<string, LucideIcon> = { Kanban: SquareKanban, LayoutGrid, List: Rows3 };
const BoardGlyph = BOXED[getPaneConfig('board').icon] ?? SquareKanban;

export interface MobileChromeBarProps {
  /** Apre la palette di ricerca (⌘K). */
  onSearch: () => void;
  /** Il «+»: arriva già montato da App, perché è lo STESSO `NewTabButton` del
   *  desktop — un secondo menu «aggiungi» sarebbe un secondo elenco di cose
   *  creabili, e divergerebbe al primo tipo di pane che si aggiunge. */
  addSlot: ReactNode;
  /** La board è la superficie davanti adesso? Decide verso e faccia del tasto. */
  boardInFront: boolean;
  /** L'interruttore: board ⇄ lista. */
  onToggleBoard: () => void;
  /** Apre la pane Profilo — statistiche e identità in una tab, non in una
   *  modale. Chi passa la callback la instrada su `topics:open-utility`. */
  onOpenProfile: () => void;
  /**
   * «Is this screen a single column?» — DECIDED BY WHOEVER MOUNTS THIS, exactly
   * like the row of `StandaloneChatGroup`, and for the same reason.
   *
   * This row used to read `useMobile().isMobile`, i.e. `<768 || (touch &&
   * <1024)`, while the shell folds into one column at 768 flat. On an iPhone
   * held sideways (844x390) the two contradicted each other: the ~60px row
   * appeared ON TOP of the desktop layout with its fixed sidebar column, the
   * app root reserved `--mobile-chrome-h` anyway (15% of a 390-tall viewport),
   * and above all `boardInFront` — which is computed from the LAYOUT predicate
   * and is therefore false there — stayed false forever: the middle button
   * always took the «open the board AND collapse the sidebar» branch, so it
   * never came back and every press closed the drawer. The switch was one-way
   * because its two ends were looking at two different screens.
   *
   * Now there is one predicate: the one App computes (`useLayoutMobile`), the
   * same one it computes `boardInFront` with. The docstring below claims «it
   * only exists under 768px», and that is finally true.
   */
  mobile: boolean;
  /** A chat is in front and the drawer is closed: no row (MOBILE-CHROME-17). */
  hidden: boolean;
  /** How many chats are waiting for you: the length of the ⌘J queue. */
  waitingCount: number;
  /** The ⌘J step, taken by the sidebar. */
  onNextWaiting: () => void;
}

export function MobileChromeBar({ onSearch, addSlot, boardInFront, onToggleBoard, onOpenProfile, mobile, hidden, waitingCount, onNextWaiting }: MobileChromeBarProps) {
  const tr = useT();
  // The safe-area insets stay a DEVICE question, not a width one: `useMobile`
  // still answers it. The width does not: it comes in.
  const { safeAreaInsets } = useMobile();
  const keyboardVisible = useOnScreenKeyboard();
  const isMobile = mobile;
  const barraRef = useRef<HTMLDivElement>(null);
  const slotRefs = useRef<Array<HTMLDivElement | null>>([]);
  const [forme, setForme] = useState<FormaScatola[]>([]);

  const attivo = isMobile && !keyboardVisible && !hidden;
  // Back from a chat the row arrives with the drawer, at its pace: standing
  // still it would cover the chat's field before the list gets there.
  const [withDrawer, setWithDrawer] = useState(false);
  if (hidden && !withDrawer) setWithDrawer(true);
  if (keyboardVisible && !hidden && withDrawer) setWithDrawer(false);
  // How tall a slab is: the 44 band it is read in, plus the safe-area strip it
  // now covers instead of floating above. It is also what the arc is given as
  // the box height, so the outer corner can be as round as the glass is: half
  // of 78 leaves room for the concentric radius, half of 44 did not.
  // The band the row takes: the 44 plus the safe-area strip. The slab inside it
  // stands one PASSO off the bottom edge (08/12: the same air below as at the
  // sides and between), so the band never goes below the slab's minimum plus it.
  const buttonHeight = Math.max(MIN_HEIGHT + PASSO, ALTEZZA + Math.max(0, safeAreaInsets.bottom));

  // Le alzate si ricalcolano quando cambia la LARGHEZZA (rotazione, finestra
  // ridimensionata) o la fascia inferiore. Si leggono i rettangoli veri e non
  // le misure previste: le scatole hanno etichette di lunghezza diversa, e
  // indovinarle qui vorrebbe dire riscrivere il layout del browser a mano.
  const misura = useCallback(() => {
    const barra = barraRef.current;
    if (!barra) return;
    const largo = barra.getBoundingClientRect().width;
    const scatole = slotRefs.current.filter((n): n is HTMLDivElement => !!n).map((n) => {
      const r = n.getBoundingClientRect();
      return { x: r.left - barra.getBoundingClientRect().left, larghezza: r.width };
    });
    if (scatole.length === 0) return;
    const raggio = raggioSchermo(
      safeAreaInsets.bottom,
      parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--screen-corner-radius')),
      { width: window.screen.width, height: window.screen.height },
    );
    const next = formaFila({
      larghezza: largo,
      scatole,
      raggio,
      // ONE STEP OFF THE BOTTOM EDGE (08/12), as off the sides and between two
      // buttons: with the same inset on both axes the outer corner is truly
      // concentric with the glass. The floor is a minimum, so the arc still
      // lifts a slab further only where it bites harder than that.
      pavimento: PASSO,
      altezza: buttonHeight - PASSO,
      standard: RADIUS_STANDARD,
    });
    setForme((prec) => (
      prec.length === next.length
        && prec.every((v, i) => v.alzata === next[i].alzata && v.curvatura === next[i].curvatura && v.lato === next[i].lato)
        ? prec
        : next
    ));
  }, [safeAreaInsets.bottom, buttonHeight]);

  useLayoutEffect(() => {
    if (!attivo) return;
    misura();
    // `resize` E l'osservatore, non uno solo. L'osservatore vede cambiare la
    // SCATOLA della barra; il raggio dello schermo invece arriva da una
    // variabile CSS (`--screen-corner-radius`), e cambiarla non muove nessuna
    // scatola — senza l'ascolto diretto, una shell che dichiara il raggio dopo
    // il montaggio non farebbe ricalcolare niente.
    window.addEventListener('resize', misura);
    const barra = barraRef.current;
    if (!barra || typeof ResizeObserver === 'undefined') return () => window.removeEventListener('resize', misura);
    const ro = new ResizeObserver(() => misura());
    ro.observe(barra);
    return () => { ro.disconnect(); window.removeEventListener('resize', misura); };
  }, [attivo, misura]);

  // L'altezza pubblicata. Zero quando la barra non c'è — così la banda
  // riservata sparisce insieme a lei invece di restare come spazio morto.
  // A layout effect, not a passive one: the `.scroll-under-chrome::after` spacer
  // reads this variable, and publishing it after the first paint grew the spacer
  // a frame later, which the page counted as a layout shift on return to a pane.
  useLayoutEffect(() => {
    const radice = document.documentElement;
    const release = () => radice.style.setProperty(MOBILE_CHROME_H_VAR, '0px');
    if (!attivo) {
      release();
      return release;
    }
    const h = barraRef.current?.getBoundingClientRect().height ?? 0;
    radice.style.setProperty(MOBILE_CHROME_H_VAR, `${Math.round(h)}px`);
    return release;
  }, [attivo, forme]);

  // Keyboard open, or a chat: the row steps aside, the reader of the load sample does not (one per window).
  if (!attivo) return isMobile ? <LoadSampler /> : null;

  // Prima della prima misura non si inventa una curva: raggio standard e
  // nessuna alzata, cioè la fila dritta di uno schermo squadrato.
  const forma = (i: number): FormaScatola => forme[i] ?? { alzata: PASSO, curvatura: RADIUS_STANDARD, lato: null };

  return (
    <>
    <LoadSampler />
    <div
      ref={barraRef}
      data-testid="mobile-chrome-bar"
      role="toolbar"
      aria-label={tr('names.commands')}
      // NO GROUND AND NO HAIRLINE. The strip used to paint `bg-app-chrome` plus
      // a top border, so the buttons floated on a bar that was itself a
      // surface; asked from a phone (card 1e015ad6), the bar goes away and the
      // buttons stay. They carry their own skin (`RAISED_CONTROL` + `edge-lit`),
      // which is what made them readable in the first place, and what scrolls
      // past underneath is the app: exactly like the header at the other end.
      //
      // `items-stretch` (the default, and it is the point): every slab is as
      // tall as the strip minus the air above it, and it is `marginBottom` that
      // lifts the two ends by however much the arc eats there.
      className={`phone-bar fixed bottom-0 left-0 right-0 flex ${withDrawer ? 'phone-bar-with-drawer' : ''}`}
      style={{
        zIndex: 60,
        // ONE STEP FROM THE EDGE, the same as between the buttons (asked on
        // 08/12: the edge gap must equal the gap between buttons). In
        // landscape the notch band wins when wider.
        // The arc reads the real boxes (`misura`), so the outer corner stays
        // concentric with the glass at this inset too.
        paddingLeft: `max(var(--sal), ${PASSO}px)`,
        paddingRight: `max(var(--sar), ${PASSO}px)`,
        paddingTop: SOPRA,
        gap: `${PASSO}px`,
        height: `${Math.round(SOPRA + buttonHeight)}px`,
      }}
    >
      {/* Le cinque caselle. Il `ref` che le misura sta DENTRO questo componente e
          non in un figlio: scrivere nel ref di qualcun altro passandoglielo
          come prop è la mutazione di un argomento, e il cancello del lint la
          ferma — giustamente, perché renderebbe la misura di questa fila una
          cosa che un altro componente può rompere da fuori. */}
      <div ref={(n) => { slotRefs.current[0] = n; }} className="flex flex-1 min-w-0" style={{ marginBottom: forma(0).alzata }}>
        <BottoneFila etichetta={tr('palette.sheetTitle')} onClick={onSearch} testId="mobile-chrome-search" forma={forma(0)}>
          <Search {...BAR_GLYPH} aria-hidden="true" />
        </BottoneFila>
      </div>

      {/* Il «+» sta in mezzo, dove nessun bordo arriva: il suo raggio è quello
          standard di `triggerVariant="bar"` e non c'è niente da passargli. */}
      <div ref={(n) => { slotRefs.current[1] = n; }} className="flex flex-1 min-w-0" style={{ marginBottom: forma(1).alzata }}>
        {addSlot}
      </div>

      <div ref={(n) => { slotRefs.current[2] = n; }} className="flex flex-1 min-w-0" style={{ marginBottom: forma(2).alzata }}>
        <BottoneFila
          etichetta={boardInFront ? 'Tab' : 'Task'}
          onClick={onToggleBoard}
          attivo={boardInFront}
          testId="mobile-chrome-board"
          forma={forma(2)}
          // Il tasto dice DOVE PORTA, e lo dice anche a chi non vede: con la
          // board davanti porta indietro alla lista, altrimenti alla board.
          // Ed è per questo che NON dichiara `aria-pressed`: vedi `BottoneFila`.
          titolo={tr(boardInFront ? 'sidebar.backToTabs' : 'sidebar.openTaskList')}
        >
          {boardInFront ? <Rows3 {...BAR_GLYPH} aria-hidden="true" /> : <BoardGlyph {...BAR_GLYPH} aria-hidden="true" />}
        </BottoneFila>
      </div>

      {/* The ⌘J door, before the profile: in the middle, where no edge reaches,
          so its radius is the standard one. Alive at zero too (A5): with an
          empty queue it opens the Inbox's Now instead of stepping. */}
      <div ref={(n) => { slotRefs.current[3] = n; }} className="flex flex-1" style={{ marginBottom: forma(3).alzata, minWidth: WAITING_DOOR_MIN }}>
        <WaitingDoor waitingCount={waitingCount} onClick={onNextWaiting} forma={forma(3)} />
      </div>

      {/* Il profilo è l'ULTIMA porta, quindi è lui a prendere la curva dell'angolo
          destro: prima ce l'aveva il tasto della board, che adesso sta in mezzo
          e torna standard. Il verso non è scritto qui — lo decide `formaFila`
          guardando da che bordo dista meno — e per questo aggiungere una porta
          non ha richiesto di toccare l'arco. */}
      <div ref={(n) => { slotRefs.current[4] = n; }} className="flex flex-1 min-w-0" style={{ marginBottom: forma(4).alzata }}>
        <PortaProfilo onClick={onOpenProfile} forma={forma(4)} saidBeside={waitingCount === 0} />
      </div>
    </div>
    </>
  );
}

/** The phone's one reader of the load: `MacLoadLine` draws what it publishes. */
function LoadSampler() {
  useLoadSampler();
  return null;
}

/**
 * THE ⌘J DOOR SAYS WHERE IT GOES. With chats stopped it takes you to the next
 * one, under their name and their number. With none it opens the bell's sheet
 * (A5), so it carries the bell's name and the bell's number: five things to look
 * at behind an empty button read as nothing.
 */
function WaitingDoor({ waitingCount, onClick, forma }: { waitingCount: number; onClick: () => void; forma: FormaScatola }) {
  const tr = useT();
  const { badge } = useInboxBadge();
  const bell = waitingCount === 0;
  const count = bell ? badge.count : waitingCount;
  return (
    <BottoneFila
      etichetta={tr(bell ? 'inbox.title' : 'sidebar.waitingDoor')}
      onClick={onClick}
      testId="mobile-chrome-waiting"
      forma={forma}
      titolo={tr(bell ? 'inbox.title' : 'sidebar.waitingDoorTitle')}
      // The number is only drawn (the badge), so the name has to say it:
      // the label and the count, zero included when nothing waits.
      accessibleName={tr(bell ? 'inbox.button.total' : 'sidebar.waitingDoorName', { n: count })}
    >
      <span className="relative flex">
        {/* A door, not a state: its number is not amber, so it never wears the bell of who asks (LAYOUT-51). */}
        <CircleAlert {...BAR_GLYPH} aria-hidden="true" />
        <NotificationBadge count={count} variant={bell ? 'needsYou' : 'default'} className="absolute -top-1.5 left-full -ml-2" />
      </span>
    </BottoneFila>
  );
}

/**
 * LA PORTA DEL PROFILO — la faccia, e dietro l'account.
 *
 * È un componente a parte, e non due righe dentro la barra, per una ragione che
 * si paga: chiedere «chi sei» è una chiamata di rete, e un hook scritto nel
 * corpo della barra girerebbe anche sul desktop, dove la barra non si disegna
 * affatto (`return null` arriva DOPO gli hook). Montato solo qui, la domanda si
 * fa solo dove la risposta si vede.
 */
function PortaProfilo({ onClick, forma, saidBeside }: { onClick: () => void; forma: FormaScatola; /** The door beside carries the bell's number (`WaitingDoor`). */ saidBeside: boolean }) {
  const tr = useT();
  const { nome, avatarUrl } = useProfileIdentity();
  const sigla = nome ? iniziali(nome) : '';
  const title = nome ? tr('sidebar.profileDoorTitleNamed', { nome }) : tr('sidebar.profileDoorTitle');
  // THE BELL LIVES BEHIND THIS DOOR, so the door speaks for it, from the bell's own reading: in amber only what waits for
  // the person, the same number the bell says. With nothing to decide and something to read, a neutral dot at most.
  // Drawn ONCE: the same number on two doors side by side reads as two lots of things.
  const { badge, other } = useInboxBadge();
  const waits = badge.count;
  const name = [title, waits > 0 && tr('sidebar.profileDoorWaits', { n: waits }), other > 0 && tr('sidebar.profileDoorOther', { n: other })].filter(Boolean).join(', ');

  return (
    <BottoneFila
      etichetta={tr('sidebar.profileDoor')}
      onClick={onClick}
      testId="mobile-chrome-profile"
      forma={forma}
      titolo={title}
      accessibleName={name}
    >
      <span className="flex min-w-0 items-center gap-1">
        <span className="relative flex flex-shrink-0">
        {avatarUrl ? (
          <img src={avatarUrl} alt="" className={`${BAR_FACE_CLASS} flex-shrink-0 rounded-full object-cover`} />
        ) : sigla ? (
          // Le iniziali stanno nello STESSO quadrato d'inchiostro dei glifi: se il cerchio
          // cambiasse misura con la lunghezza del nome, la fila si muoverebbe da
          // sola al primo login — e le alzate dell'arco si rimisurano su quella
          // larghezza.
          <span className={`flex ${BAR_FACE_CLASS} flex-shrink-0 items-center justify-center rounded-full bg-primary text-mini font-semibold text-white`}>
            {sigla}
          </span>
        ) : (
          <CircleUser {...BAR_GLYPH} aria-hidden="true" />
        )}
          <NotificationBadge count={saidBeside ? 0 : waits} variant="needsYou" className="absolute -top-1.5 left-full -ml-2" testId="mobile-chrome-profile-count" />
          {waits === 0 && other > 0 && <span aria-hidden="true" data-testid="mobile-chrome-profile-dot" className="absolute -right-1 -top-0.5 h-2 w-2 rounded-full bg-app-text-tertiary" />}
        </span>
      </span>
    </BottoneFila>
  );
}

/**
 * Il bersaglio: 44 di altezza e almeno 64 di larghezza, glifo sopra ed
 * etichetta sotto.
 *
 * L'etichetta non è decorazione. Due icone sole in mezzo a una fascia larga
 * sono un indovinello — è la ragione per cui la matita ha la sua parola —
 * e qui le stanze sono cinque, di cui una cambia faccia: senza la parola,
 * «Task»/«Tab» sarebbero due glifi che si alternano senza dire perché.
 *
 * ── DICONO DOVE PORTANO, NON DI ESSERE PREMUTI ─────────────────────────────
 * Nessuno dei cinque dichiara `aria-pressed`, e quello della board l'ha perso.
 * Un `aria-pressed` è la promessa di un interruttore: il nome resta fermo e a
 * cambiare è lo STATO. Qui succedeva il contrario — con la board davanti il
 * tasto si chiamava «Tab» ed era «premuto», cioè ad alta voce diventava «Tab,
 * premuto» per un tasto che serviva a USCIRE dalla board. Due informazioni che
 * si contraddicono valgono meno di una sola: resta il nome, che dice dove si
 * va («Torna alla lista delle tab» / «Apri la lista dei task»), e la campitura,
 * che dice dove si è. Per la stessa ragione la fila è una `toolbar` e non un
 * `tablist`: `role="tab"` promette un `tabpanel` che questi tasti non
 * governano — la ricerca apre una palette, il «+» un menu — e una selezione fra
 * cinque che non è mai esistita.
 *
 * ── HANNO LA FACCIA DI UN TASTO, NON DI UN LINK ────────────────────────────
 * `raised-control` + `edge-lit`, cioè la pelle che porta ogni comando
 * dell'app: campitura di un gradino sopra il fondo e il filo di luce in cima.
 * Nascevano piatti — colore solo sotto il dito — e un comando che si vede solo
 * mentre lo premi è un comando che non si trova (chi usa la app: «i tasti devono
 * avere il design classico dei tasti, come il + che c'era»).
 *
 * ── E L'ANGOLO ESTERNO SEGUE L'ARCO DELLO SCHERMO ──────────────────────────
 * `forma.lato` dice quale dei due angoli bassi guarda il bordo tondo e
 * `forma.curvatura` con che raggio, concentrico a quello del vetro. Va scritto
 * INLINE e non come classe: è un numero che cambia col dispositivo e con la
 * rotazione, e Tailwind compila le classi che vede nel sorgente. Il filo di
 * `edge-lit` lo segue da sé — quel bordo eredita il raggio (`inherit`).
 */
function BottoneFila({ etichetta, onClick, children, attivo, testId, titolo, forma, accessibleName }: {
  etichetta: string;
  onClick: () => void;
  children: ReactNode;
  attivo?: boolean;
  testId?: string;
  titolo?: string;
  forma: FormaScatola;
  /** The accessible name when it must carry more than the title, e.g. a
   *  count that is only drawn. The title then stays the tooltip. */
  accessibleName?: string;
}) {
  // No `disabled`: every door of the row answers (A5 took the last dead one —
  // «In attesa» at zero opens the Inbox's Now). MOBILE-CHROME-06 still
  // measures the ground of every door at rest.
  // The pressed door keeps the OPAQUE ground of the others and darkens it with
  // a tint layered on top (`.raised-control-pressed`, index.css).
  // The sidebar's active tint alone is 5% black over nothing: the Board's cards
  // scrolling under the bar read straight through the «Tab» door.
  const tone = attivo
    ? `${RAISED_CONTROL} raised-control-pressed text-primary`
    : `${RAISED_CONTROL} text-app-text`;
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId}
      title={titolo ?? etichetta}
      aria-label={accessibleName ?? titolo ?? etichetta}
      // `h-full`: the slab is as tall as the strip. The glyph is CENTRED in it
      // on both axes (`items-center justify-center`) and the word is out of
      // flow, hanging under the glyph, so the centre of the icon IS the centre
      // of the button (MOBILE-GEOM-02) whatever the word is.
      className={`edge-lit relative flex flex-1 min-w-0 h-full items-center justify-center px-1 transition-colors ${tone}`}
      style={cornersQueue(forma)}
    >
      {children}
      <span className="pointer-events-none absolute inset-x-0 whitespace-nowrap text-center text-mini font-medium leading-none" style={{ top: BAR_LABEL_TOP }}>{etichetta}</span>
    </button>
  );
}

/**
 * I quattro raggi di un tasto della fila.
 *
 * Solo l'angolo BASSO esterno cambia: è l'unico che incontra il vetro tondo.
 * Alzare anche quello in alto farebbe una goccia, e in cima non c'è nessun
 * arco da seguire.
 */
function cornersQueue({ curvatura, lato }: FormaScatola): { borderRadius: string } {
  const s = `${RADIUS_STANDARD}px`;
  const c = `${curvatura}px`;
  // Ordine CSS: alto-sinistra, alto-destra, basso-destra, basso-sinistra.
  if (lato === 'sinistra') return { borderRadius: `${s} ${s} ${s} ${c}` };
  if (lato === 'destra') return { borderRadius: `${s} ${s} ${c} ${s}` };
  return { borderRadius: s };
}
