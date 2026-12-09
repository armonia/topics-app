import { Suspense, lazy, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { WifiOff, DatabaseZap } from 'lucide-react';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { IdentityBlock } from './IdentityBlock';
import { SystemRow } from './SystemRow';
import type { SidebarCommands } from './ProfileMenu';
import { SEGNALE_ATTESA, SEGNALE_GUASTO } from './chromeSignals';
import type { ConnectionStatus } from '@/types';
import { MOBILE_BAR_STEP, RAISED_CONTROL, ROW_INSET } from '@/lib/selectionStyles';
import { clearBootDegraded, degradedNotice, watchBootDegraded, type BootDegraded } from '@/lib/shell/bootDegraded';
import { useMobile } from '@/hooks/useMobile';
import { useT } from '@/hooks/useT';
import { useProviderHold } from '@/state/providerHold';
import { usePlanUsage } from '@/state/planUsage';
import { PLAN_USAGE_WARN_AT } from '../../../../shared/provider-hold';
import { ProviderLimitNotice } from './ProviderLimitNotice';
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
/**
 * THE TRANSPORT ALARMS, ON THEIR OWN: the websocket that is not connected, the
 * «cached data» notice, the shell's degraded boot with its way out.
 *
 * They live in a component of THEIR OWN, split from the identity band, because
 * the two halves of this bar have different audiences. `App` used to mount the
 * whole thing inside `{!isMobile && (…)}`, and these rows were the ONLY
 * surfaces in all of `client/src` that name the connection state: on the PHONE
 * — the device that actually loses the network, in a lift or underground —
 * there was no element saying «Offline» or «Reconnecting…» at all. What was
 * left was the dot in the drawer header, which with the drawer closed is zero
 * wide and off screen: an alarm that needs a gesture to be seen is not an
 * alarm. Spec SIDEBAR-STATUS-01 says «an ALARM is not a statistic», and every
 * one of its scenarios used to start with «GIVEN a desktop».
 *
 * The identity stays desktop-only, and that is not an oversight: it is a band
 * with a RESPONSIVE contract on the column widths, and on the phone the same
 * question is already answered by the fourth door of the bottom row.
 */
export function TransportAlarms({ wsStatus, dataNotice, inset, hidden = false, floating = false }: {
  wsStatus?: ConnectionStatus;
  dataNotice?: string | null;
  /** The phone band: no slab behind the cards, so each card carries the skin of
   *  the bottom bar's buttons (raised glass + shadow) and they stand one bar
   *  step (6px, `pt-1.5`) apart and above the bar. */
  floating?: boolean;
  /** The side inset of the rows. In the column it is the sidebar row inset; in
   *  the phone band it is dictated by the safe area. */
  inset?: { left: string; right: string };
  hidden?: boolean;
}) {
  const tr = useT();
  const { isMobile } = useMobile();
  const padLeft = inset?.left ?? ROW_INSET;
  const padRight = inset?.right ?? ROW_INSET;
  const row = floating ? 'pt-1.5' : 'py-1';
  const card = floating ? `${RAISED_CONTROL} raised-control-overlay edge-lit` : 'border border-app-border bg-app-hover/60';
  // The plan's usage window is spent (server/lib/provider-hold.ts): every turn
  // would end on a 429 until the reset, so the server holds the fleet and the
  // resumes. Said here, once, for the whole app: 27 silent retries per chat
  // were how the person found out on 2026-09-04.
  const providerHold = useProviderHold();
  const planUsage = usePlanUsage();
  // The row appears only when the number would change what someone does. Below
  // the warning line it is true and useless (nobody stops at 12%), and once the
  // hold is in force its notice replaces the approaching-limit reading.
  const fiveHour = planUsage?.fiveHour ?? null;
  const planNotice = !providerHold && fiveHour && fiveHour.utilization >= PLAN_USAGE_WARN_AT ? fiveHour : null;

  /**
   * L'ATTESA MUTA, DETTA.
   *
   * E' il solo stato in cui «sto riconnettendo» e' una bugia per omissione:
   * non sta tornando su niente da solo, perche' il guscio aspetta un server che
   * questa macchina aveva e non ha piu'. La frase nomina la causa e stampa il
   * percorso completo del marcatore, che e' l'unica via d'uscita e vive in una
   * cartella dove non passa nessuno. Compare SOLO sul verdetto esplicito del
   * guscio (`bootDegraded.ts`): un riavvio normale resta il pallino ambra.
   */
  const [degraded, setDegraded] = useState<BootDegraded | null>(null);
  const [degradedFixFailed, setDegradedFixFailed] = useState(false);
  const connected = wsStatus === 'connected';
  // IT KEEPS ASKING, AND IT BELIEVES THE LAST ANSWER. Stopping at the first yes
  // left the sentence and its button up after the shell had retracted the
  // verdict, and the button then answered "not degraded" (card c0faad1d): the
  // shell publishes the marker path before the search and takes it back on the
  // branch where deleting the marker changes nothing.
  useEffect(() => {
    if (connected) return;
    return watchBootDegraded((d) => {
      setDegraded(d);
      // A failure message about a marker the shell no longer names would outlive
      // its subject.
      if (!d) setDegradedFixFailed(false);
    });
  }, [connected]);
  const degradedLines = degradedNotice(degraded, wsStatus);

  if (hidden) return null;
  return (
    <>
      {/* GLI ALLARMI STANNO SOPRA LA FASCIA, non sotto: compaiono e spariscono,
          e una riga che appare SOTTO qualcosa di permanente sposta in su cio'
          che stavi guardando. Sopra, spinge giu' se stessa. */}
      {degradedLines && (
        <div
          data-testid="boot-degraded-notice"
          className={`flex flex-col gap-0.5 pt-1 pb-1.5 text-mini leading-snug ${SEGNALE_ATTESA}`}
          style={{
            paddingLeft: inset?.left ?? (isMobile ? 'max(32px, var(--sal))' : ROW_INSET),
            paddingRight: inset?.right ?? (isMobile ? 'max(32px, var(--sar))' : ROW_INSET),
          }}
        >
          <span>{tr(degradedLines.whyKey, { port: degradedLines.port })}</span>
          <span>{tr(degradedLines.wayOutKey)}</span>
          <span className="font-mono text-app-text-secondary select-text break-all">
            {degradedLines.markerPath}
          </span>
          {/* THE WAY OUT, DONE. Printing an AppData path and asking the person to
              quit the app, find it in a file manager and delete it by hand is a
              way out only on paper — and it is asked on the machine where the app
              is the thing that stopped working. The button does exactly what the
              sentence describes; the path stays above it, because a shell too old
              for the command still has only that. */}
          <button
            type="button"
            data-testid="boot-degraded-fix"
            className="mt-1 self-start underline underline-offset-2 hover:no-underline"
            onClick={async () => {
              setDegradedFixFailed(false);
              await clearBootDegraded();
              // Reached only when nothing happened: a success never returns here.
              setDegradedFixFailed(true);
            }}
          >
            {tr('statusBar.degraded.fix')}
          </button>
          {degradedFixFailed && <span>{tr('statusBar.degraded.fixFailed')}</span>}
        </div>
      )}

      {/* WebSocket connection status, in the same bordered-pill shape as
          `ProviderLimitNotice` below it: icon + compact label, not a bare dot
          and a line of text. Offline = red, connecting/reconnecting = amber
          with a spinning icon (there is real activity to show, unlike the old
          pulsing dot which pulsed the same way whether retrying or stuck). */}
      {wsStatus && wsStatus !== 'connected' && (
        <div className={row} style={{ paddingLeft: padLeft, paddingRight: padRight }}>
          <span
            data-testid="ws-connection-status"
            title={tr('statusBar.wsTitle')}
            className={`flex w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-1.5 ${card}`}
          >
            {wsStatus === 'offline'
              ? <WifiOff size={15} aria-hidden="true" className={`shrink-0 ${SEGNALE_GUASTO}`} />
              : <SparkLoader size={15} activity="sync" className={`shrink-0 ${SEGNALE_ATTESA}`} />}
            <span className={`truncate text-compact font-medium ${wsStatus === 'offline' ? SEGNALE_GUASTO : SEGNALE_ATTESA}`}>
              {wsStatus === 'connecting' ? 'Connecting…' : wsStatus === 'reconnecting' ? 'Reconnecting…' : 'Offline'}
            </span>
          </span>
        </div>
      )}

      {wsStatus === 'connected' && (providerHold || planNotice) && (
        <div className={row} style={{ paddingLeft: padLeft, paddingRight: padRight }}>
          <ProviderLimitNotice
            key={providerHold ? `hold-${providerHold.untilMs}-${providerHold.window}` : 'usage'}
            hold={providerHold}
            usage={planNotice}
            floating={floating}
          />
        </div>
      )}

      {/* Data-fetch notice (e.g. "Using cached data — server unreachable").
          Shown only when the WS IS connected: otherwise the line above already
          says it, and two amber rows for one outage read as two outages. */}
      {wsStatus === 'connected' && dataNotice && (
        <div className={row} style={{ paddingLeft: padLeft, paddingRight: padRight }}>
          <span
            data-testid="data-notice"
            title={dataNotice}
            className={`flex w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-1.5 ${card}`}
          >
            <DatabaseZap size={15} aria-hidden="true" className={`shrink-0 ${SEGNALE_ATTESA}`} />
            <span className={`truncate text-compact font-medium ${SEGNALE_ATTESA}`}>{dataNotice}</span>
          </span>
        </div>
      )}

    </>
  );
}

export function SidebarStatusBar({ wsStatus, dataNotice, commands, systemOpen = false }: {
  /** The System page is open in a tab: its row shows as selected. */
  systemOpen?: boolean;
  wsStatus?: ConnectionStatus;
  dataNotice?: string | null;
  /** The commands of the column, on their way to the user card's menu: on the
   *  desktop that card is the only door of the chrome, so they travel through
   *  here rather than hanging off a dropdown at the top. */
  commands: SidebarCommands;
}) {
  return (
    <>
      {/* The very same rows that on the phone live in the bottom band
          (`MobileTransportBand`): one component, mounted in two places. */}
      <TransportAlarms wsStatus={wsStatus} dataNotice={dataNotice} />

      {/* ONLY THE HOME INDICATOR IS LEFT ON THIS WRAPPER. The bottom breathing
          room itself belongs to the band and is written on the band
          (`IdentityBlock`, `paddingBottom: ROW_INSET`), because a wrapper's
          padding STACKS on the child's: this div used to add ROW_INSET under a
          block that already had `pb-1`, and the foot ended up 10px deep against
          6px at the sides — measured 2026-08-31. */}
      <div style={{ paddingBottom: 'var(--sab, 0px)' }}>
        <SystemRow open={systemOpen} />
        <IdentityBlock
          commands={commands}
          // The alarm the title dot used to carry. It rides on the card's dot
          // now, because the title is no longer a control: same rule as before,
          // one dot, and the alarm outranks the load tint on it.
          alarm={(wsStatus !== undefined && wsStatus !== 'connected') || !!dataNotice}
        />
      </div>
    </>
  );
}

/**
 * Mobile notices stay above the navigation, visible with the drawer closed.
 * The measured height reserves exactly the space they use; an empty band or
 * an open keyboard reserves nothing. Status subscriptions stay mounted.
 */
export function MobileTransportBand({ wsStatus, dataNotice, keyboardVisible }: {
  wsStatus?: ConnectionStatus;
  dataNotice?: string | null;
  keyboardVisible: boolean;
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
      style={{ zIndex: 59, bottom: 'var(--mobile-chrome-h, 0px)' }}
    >
      <TransportAlarms
        wsStatus={wsStatus}
        dataNotice={dataNotice}
        hidden={keyboardVisible}
        floating
        // The bottom bar's step from the glass edge (`PASSO` in MobileChromeBar).
        inset={{ left: `max(var(--sal), ${MOBILE_BAR_STEP}px)`, right: `max(var(--sar), ${MOBILE_BAR_STEP}px)` }}
      />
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
