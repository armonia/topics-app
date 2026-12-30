import { Suspense, lazy, useLayoutEffect, useRef } from 'react';
import { BackgroundPagesChip } from './BackgroundPagesChip';
import { IdentityBlock } from './IdentityBlock';
import type { SidebarCommands } from './ProfileMenu';
import { BAND_OWN_PROPERTY, MOBILE_BAR_STEP, NOTICE_LIFT_PROPERTY, ROW_INSET } from '@/lib/selectionStyles';
import { SystemNoticeBar } from '../System/SystemNoticeBar';
import { useUnsent } from '@/state/unsentMessages';

// Rare state (messages that expired unsent): kept out of the eager bundle, the
// same way the grid loads it.
const UnsentBanner = lazy(async () => {
  const { UnsentBanner: Body } = await import('../Layout/UnsentBanner');
  return { default: Body };
});

/**
 * IL FONDO DELLA COLONNA: chi sei, e cosa non va.
 *
 * Qui c'era una striscia densa di cifre — memoria, CPU, fotogrammi, versione,
 * un bottone di riavvio — larga quanto la colonna e alta ventotto pixel. Non
 * c'e' piu': quelle sono statistiche, cioe' cose che si vanno a GUARDARE due
 * volte a settimana, e adesso sono tre righe col chevron dentro il menu
 * «Topics» (`SidebarSystemMenu`), le stesse su desktop e su telefono. Prima
 * erano due implementazioni della stessa risposta, una per schermo.
 *
 * QUELLO CHE NON PUO' STARE DIETRO UN GESTO E' RIMASTO QUI. Un allarme si deve
 * vedere senza aprire niente: il websocket che non e' connesso, l'avviso «dati
 * dalla cache», l'avvio degradato del guscio con la sua via d'uscita. Le
 * statistiche vivono dietro un gesto, gli allarmi no. Accanto alla parola
 * «Topics» c'e' anche un pallino che pulsa quando ce n'e' uno (`TopicsLoadDot`),
 * cosi' il menu si apre gia' sapendo perche'.
 *
 * E LA FASCIA DELL'IDENTITA', che e' l'altra meta' e non se n'e' mai andata:
 * chi sei, le organizzazioni, le persone intorno. Il 07/08 la barra era gia'
 * tornata quaggiu' proprio per questo — «dove sono finiti gli account?» — e
 * spostarla di nuovo per portare via le cifre sarebbe stato uno scambio, non
 * una cura.
 */
export function SidebarStatusBar({ commands }: {
  /** The commands of the column, on their way to the user card's menu: on the
   *  desktop that card is the only door of the chrome, so they travel through
   *  here rather than hanging off a dropdown at the top. */
  commands: SidebarCommands;
}) {
  return (
    <>
      <BackgroundPagesChip row="py-1" padLeft={ROW_INSET} padRight={ROW_INSET} floating={false} />

      {/* ONLY THE HOME INDICATOR IS LEFT ON THIS WRAPPER. The bottom breathing
          room itself belongs to the band and is written on the band
          (`IdentityBlock`, `paddingBottom: ROW_INSET`), because a wrapper's
          padding STACKS on the child's: this div used to add ROW_INSET under a
          block that already had `pb-1`, and the foot ended up 10px deep against
          6px at the sides — measured 2026-08-31. */}
      <div style={{ paddingBottom: 'var(--sab, 0px)' }}>
        {/* «Sistema» is not a row here any more (18/12): it is an entry of
            the user menu; its problems are listed in the bell. */}
        <IdentityBlock commands={commands} />
      </div>
    </>
  );
}

/**
 * Mobile notices stay above the navigation, visible with the drawer closed.
 * The measured height reserves exactly the space they use; an empty band or
 * an open keyboard reserves nothing. Status subscriptions stay mounted.
 */
export function MobileTransportBand({ keyboardVisible, drawerOpen }: {
  keyboardVisible: boolean;
  /** The drawer covers the chat: the notices stand on the buttons again. */
  drawerOpen: boolean;
}) {
  const bandRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = document.documentElement;
    const band = bandRef.current;
    const measure = () => {
      const value = `${band?.getBoundingClientRect().height ?? 0}px`;
      if (root.style.getPropertyValue('--mobile-transport-h') !== value) root.style.setProperty('--mobile-transport-h', value);
    };
    measure();
    const observer = new ResizeObserver(measure);
    if (band) observer.observe(band);
    return () => { observer.disconnect(); root.style.removeProperty('--mobile-transport-h'); };
  }, [keyboardVisible]);
  const hasUnsent = useUnsent().messages.length > 0;
  // Like the mobile navigation, leave the visual viewport to the editor when
  // the software keyboard is open. The height reservation is released too.
  return (
    <div
      ref={bandRef}
      data-testid="mobile-transport-band"
      // Below the row (`zIndex: 60`) on purpose: the row is how you get out of
      // here, and no notice may be allowed to cover it.
      //
      // NO GROUND AT ALL (09/12, asked by the person using the app): the
      // cards float over the lists on their own, each with the bar buttons'
      // raised glass, instead of sitting on a full-width slab. The band is
      // click-through so the gaps between cards stay part of the list behind.
      className="pointer-events-none fixed left-0 right-0 empty:hidden [&>*]:pointer-events-auto"
      style={{
        zIndex: 59,
        // Over a chat, on top of its composer block (whose height counts the notices' own room when the chat owns it).
        // Never lower than the home indicator: in a chat no row of buttons keeps it off (MOBILE-CHROME-16).
        bottom: drawerOpen
          ? 'var(--mobile-chrome-h, 0px)'
          : `max(var(--sab), var(--mobile-chrome-h, 0px) + max(0px, var(${NOTICE_LIFT_PROPERTY}, 0px) - var(${BAND_OWN_PROPERTY}, 0px)))`,
      }}
    >
      {/* The bottom bar's step from the glass edge (`PASSO` in MobileChromeBar). */}
      {!keyboardVisible && (
        <div className="empty:hidden" style={{ paddingTop: MOBILE_BAR_STEP, paddingLeft: `max(var(--sal), ${MOBILE_BAR_STEP}px)`, paddingRight: `max(var(--sar), ${MOBILE_BAR_STEP}px)` }}>
          <SystemNoticeBar floating />
        </div>
      )}
      {!keyboardVisible && <BackgroundPagesChip row="pt-1.5" padLeft={`max(var(--sal), ${MOBILE_BAR_STEP}px)`} padRight={`max(var(--sar), ${MOBILE_BAR_STEP}px)`} floating />}
      {/* Unsent messages of chats not on screen. Here and not over the grid:
          the phone's home screen is the drawer, which covers the grid, and
          this band is the one place that stays visible above the bottom bar
          whatever is open, reserving its own height so it covers nothing. */}
      {hasUnsent && !keyboardVisible && (
        <Suspense fallback={null}>
          <UnsentBanner className="mx-[max(--spacing(1.5),var(--sal))] mt-1.5" />
        </Suspense>
      )}
    </div>
  );
}
