/**
 * VersionPanel — the LEVEL that opens beside the «Version» row of the user
 * menu. Shows app info and, crucially, the system auto-update box (the desktop
 * updater surface) so the user can check / download / install updates from one
 * place. In web mode it falls back to the service-worker update hint.
 *
 * IT USED TO BE A POPOVER OF ITS OWN, anchored to the version chip and
 * portalled over the menu that hosted it: the one row of that panel that
 * answered somewhere else, on top of the thing you opened it from. It is a
 * submenu level now (`SubmenuItem`), which owns the placement, the flip at the
 * window edge, the dismissal contract and the occlusion of a native browser
 * pane. What is left here is the CONTENT, which is all this file ever was
 * about.
 */
import '../../lib/i18n-settings-words';
import { useState } from 'react';
import { Download, RefreshCw, Check, AlertCircle, Rocket, Sparkles, ChevronRight, RotateCcw } from 'lucide-react';
import { useUpdater } from '@/lib/updater';
import { useSidecarIntegrity, shouldWarnAboutSidecars } from '@/lib/sidecarIntegrity';
import { useServiceWorkerUpdate } from '@/hooks/useServiceWorkerUpdate';
import { useSystemStatus } from '@/hooks/useSystemStatus';
import { isDesktop } from '@/lib/shell';
import { useT } from '@/hooks/useT';
import type { BundleDrift } from './bundleDrift';
import { updateOffer } from './updateOffer';
import { buildAge, platformLabel } from './versionFacts';
import { VersionChip } from './VersionChip';
import { Spinner } from '../Shared/Spinner';

export function VersionPanel({
  appVersion,
  shellVersion,
  drift,
  devInstall,
  hmrAge,
  buildDate,
  buildSha,
  onOpenChangelog,
  restart,
}: {
  /** The running CLIENT bundle version (moves on every deploy). */
  appVersion: string;
  /** The native desktop shell binary version — shown only when it differs from
   *  the client (i.e. after a client-only hot-deploy, before a shell release). */
  shellVersion?: string;
  /** Set when the bundle on screen is NOT the version the repo is at: `public/`
   *  is rebuilt by hand, so it can sit days behind. Null when they agree, or
   *  when one of the two facts is missing. */
  drift?: BundleDrift | null;
  /** The server hot-delivers the bundle: a development install. */
  devInstall: boolean;
  /** Last code change under the dev server, already formatted. */
  hmrAge?: string;
  buildDate: string;
  /** Git short-hash of the webapp build ('' when unavailable) — the freshness
   *  signal: the semver only moves on release bumps. */
  buildSha?: string;
  /** Open the full "Novità" changelog modal (and close this level). */
  onOpenChangelog: () => void;
  /** The restart lives here, with the number it would change: it used to be a
   *  flat row under the menu that every visit to the menu had to read past. */
  restart?: { run: () => void; busy: boolean; label: string; highlight: boolean; desktop: boolean };
}) {
  const tr = useT();
  const { available, status, check, download, install } = useUpdater();
  // An update can land on the app and MISS a piece of it: on Windows the
  // installer skips a binary that is still running and exits 0 anyway (see
  // lib/sidecarIntegrity.ts). This popover is where the version number is read,
  // so it is where the number has to admit it is only partly true.
  const sidecars = useSidecarIntegrity();
  // Quanto tempo fa e' stata costruita: si ricava dalla data che il pannello
  // gia' riceve, senza una seconda fonte da tenere allineata.
  //
  // L'orologio si legge al MONTAGGIO, non nel corpo del render: `Date.now()`
  // durante il render e' una funzione impura (il lint lo marca, e ha ragione -
  // due render darebbero due risposte). Il pannello vive quanto resta aperto,
  // quindi un valore fissato all'apertura e' anche quello giusto: nessuno tiene
  // aperto un dropdown abbastanza da vedere «2 min fa» diventare «3 min fa».
  const [buildAgo] = useState(() => buildAge(buildDate ?? '', Date.now(), tr));
  // «AUTO» VUOL DIRE CHE NON DEVI FARE NIENTE, e allora non si chiede niente.
  //
  // Col flag `topics-dev.json` acceso le finestre si ricaricano DA SOLE a ogni
  // build (`startDevBundleReload`): l'aggiornamento arriva senza gesti. Il
  // pannello pero' continuava a mostrare «nuova versione disponibile» con il
  // suo bottone «Scarica», cioe' chiedeva di fare a mano una cosa che stava
  // gia' succedendo. Segnalato: «mi esce una nuova versione disponibile anche
  // se sono in modalita' automatica».
  const { status: sistema } = useSystemStatus(true, 60000);
  const autoUpdate = !!sistema?.server?.devReload;
  const { updateAvailable: swUpdate } = useServiceWorkerUpdate();

  return (
    <div data-testid="version-panel" className="space-y-3">
      {/* Identity */}
      <div className="flex items-baseline justify-between">
        <span className="text-prose font-semibold text-app-text">Topics</span>
        <span className="flex items-center gap-1.5">
          <VersionChip appVersion={appVersion} shellVersion={shellVersion} drift={drift} devInstall={devInstall} hmrAge={hmrAge} desktop={isDesktop} />
        </span>
      </div>
      <div className="space-y-1 text-mini text-app-text-muted">
        {/* LA DATA CON IL SUO «QUANTO TEMPO FA», ed e' qui che sta bene: la
            riga di stato la mostrava di continuo, competendo con gli fps e la
            memoria, per rispondere a una domanda che si fa una volta ogni
            tanto. Una data assoluta dice QUANDO, il tempo trascorso dice se e'
            vecchia - e la seconda e' la domanda vera. */}
        <div className="flex justify-between">
          <span>{tr('version.builtAt')}</span>
          <span className="text-app-text-secondary" data-testid="version-built-at">
            {buildDate || '-'}
            {buildAgo && <span className="ml-1 opacity-60">({buildAgo})</span>}
          </span>
        </div>
        <div className="flex justify-between"><span>Build</span><span className="text-app-text-secondary font-mono">{buildSha || '-'}</span></div>
        <div className="flex justify-between"><span>{tr('version.platform')}</span><span className="text-app-text-secondary">{platformLabel()}{isDesktop ? ' · desktop' : ''}</span></div>
        {/* Native shell version — surfaced ONLY when it lags the client (a
            client hot-deploy landed but the .app binary hasn't been released
            yet), so the two numbers never look like a contradiction. */}
        {isDesktop && shellVersion && shellVersion !== appVersion && (
          <div className="flex justify-between"><span>{tr('version.nativeApp')}</span><span className="text-app-text-secondary tabular-nums">v{shellVersion}</span></div>
        )}
      </div>

      {/* The number above says which version the REPO is at. When `public/` is
          older than that, the code on screen is a different thing, and this is
          the only place that says so: the chip cannot hold a sentence, and the
          question "which version am I on" is already answered here. */}
      {drift && (
        <div
          data-testid="version-bundle-drift"
          className="flex gap-1.5 rounded border border-amber-500/30 bg-amber-500/10 p-2 text-mini text-amber-600 dark:text-amber-400"
        >
          <AlertCircle size={12} className="mt-0.5 shrink-0" />
          <span>
            <span className="font-medium">{tr('version.drift')}</span>{' '}
            {tr('version.driftDetail', { bundle: drift.bundle, repo: drift.repo })}
          </span>
        </div>
      )}

      {/* Novità — opens the full navigable changelog modal */}
      <div className="border-t border-app-border pt-2.5">
        <button
          onClick={onOpenChangelog}
          data-testid="changelog-open"
          className="w-full flex items-center gap-1.5 px-2 py-1.5 rounded text-mini font-medium bg-primary/10 text-primary hover:bg-primary/20 transition-colors"
        >
          <Sparkles size={12} />
          <span>{tr('version.whatsNew')}</span>
          <ChevronRight size={12} className="ml-auto" />
        </button>
      </div>

      {restart && (
        <button
          type="button"
          onClick={restart.run}
          disabled={restart.busy}
          data-testid="menu-restart"
          className={`w-full flex items-center gap-1.5 px-2 py-1.5 rounded text-mini font-medium hover:bg-app-hover transition-colors ${restart.highlight ? 'text-primary' : 'text-app-text'}`}
        >
          {restart.busy
            ? <Spinner size="sm" tone="current" />
            : restart.desktop ? <RotateCcw size={12} /> : <RefreshCw size={12} />}
          <span>{restart.label}</span>
        </button>
      )}

      {/* Half applied update: the app is new, one of its binaries is not. */}
      {shouldWarnAboutSidecars(sidecars) && (
        <div
          data-testid="version-incomplete-install"
          className="flex gap-1.5 rounded border border-amber-500/30 bg-amber-500/10 p-2 text-mini text-amber-600 dark:text-amber-400"
        >
          <AlertCircle size={12} className="mt-0.5 shrink-0" />
          <span>
            <span className="font-medium">{tr('version.incompleteInstall')}</span>{' '}
            {tr('version.incompleteInstallDetail', { names: (sidecars?.bad ?? []).join(', ') })}
          </span>
        </div>
      )}

      {/* Auto-update box */}
      <div className="border-t border-app-border pt-2.5">
        <div className="text-mini uppercase tracking-wide text-app-text-muted mb-1.5">{tr('version.updates')}</div>
        <UpdateBox
          available={available}
          state={status.state}
          progress={status.progress}
          error={status.error}
          newVersion={status.version}
          swUpdate={swUpdate}
          autoUpdate={autoUpdate}
          onCheck={check}
          onDownload={download}
          onInstall={install}
        />
      </div>
    </div>
  );
}

function UpdateBox({
  available, state, progress, error, newVersion, swUpdate, autoUpdate, onCheck, onDownload, onInstall,
}: {
  available: boolean;
  state: 'idle' | 'checking' | 'up-to-date' | 'update-available' | 'downloading' | 'ready' | 'error';
  progress?: number;
  error?: string;
  newVersion?: string;
  swUpdate: boolean;
  /** Le finestre si ricaricano da sole: non c'e' niente da chiedere all'utente. */
  autoUpdate: boolean;
  onCheck: () => void;
  onDownload: () => void;
  onInstall: () => void;
}) {
  const tr = useT();
  const offer = updateOffer({ available, status: { state, progress, error, version: newVersion }, swUpdate, autoUpdate });
  const text = offer.text ? tr(offer.text.key, offer.text.params) : '';
  const label = offer.action ? tr(offer.action.labelKey) : '';
  const quiet = 'w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded text-mini font-medium hover:bg-app-hover text-app-text-secondary transition-colors';
  const primary = 'w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded text-mini font-medium bg-primary/10 text-primary hover:bg-primary/20 transition-colors';
  const line = 'flex items-center gap-1.5 text-mini text-app-text-muted';

  switch (offer.kind) {
    // Web (no native updater): surface the service-worker update if any.
    case 'web-ready':
      return <button onClick={() => window.location.reload()} className={primary}><Download size={12} /> {label}</button>;
    case 'web-current':
      return <div className="text-mini text-app-text-muted">{text}</div>;
    case 'checking':
      return <div className={line}><Spinner size="sm" tone="current" /> {text}</div>;
    case 'auto':
      return <div className={line}><RefreshCw size={12} />{text}</div>;
    case 'available':
      return (
        <div className="space-y-1.5">
          <div className="text-mini text-app-text">{text}</div>
          <button onClick={onDownload} className={primary}><Download size={12} /> {label}</button>
        </div>
      );
    case 'current':
      return (
        <div className="space-y-1.5">
          <div className={line}><Check size={12} /> {text}</div>
          <button onClick={onCheck} className={quiet}><RefreshCw size={12} /> {label}</button>
        </div>
      );
    case 'downloading':
      return <div className={line}><Download size={12} /> {text}</div>;
    case 'ready':
      return (
        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5 text-mini text-emerald-500"><Check size={12} /> {text}</div>
          <button onClick={onInstall} className="w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded text-mini font-medium bg-emerald-500/15 text-emerald-500 hover:bg-emerald-500/25 transition-colors">
            <Rocket size={12} /> {label}
          </button>
        </div>
      );
    case 'error':
      return (
        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5 text-mini text-red-500"><AlertCircle size={12} /> {text}</div>
          <button onClick={onCheck} className={quiet}><RefreshCw size={12} /> {label}</button>
        </div>
      );
    default:
      return <button onClick={onCheck} className={quiet}><RefreshCw size={12} /> {label}</button>;
  }
}
