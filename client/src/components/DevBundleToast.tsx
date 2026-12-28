/**
 * DevBundleToast — «il bundle servito è cambiato».
 *
 * Il rimpiazzo MANUALE del vecchio auto-reload silenzioso di devBundleReload
 * (vedi lib/devBundleReload.ts, «gestiamo meglio l'hot-reload» 2026-07-20).
 * Ascolta un evento solo, `BUNDLE_STALE_EVENT`, emesso SIA dal controllo di
 * revisione in sviluppo SIA dalla guardia sugli errori di chunk, e mostra un
 * avviso azionabile. La finestra non si ricarica MAI senza un clic.
 *
 * Resta un componente separato da UpdaterToast di proposito: quello guida
 * l'aggiornamento NATIVO (scarica e riavvia una release firmata), questo è il
 * ricarico in pagina di un bundle ricostruito. Cicli di vita diversi, stesso
 * avviso di sistema (`SystemNotice`).
 */
import { useEffect, useState } from 'react';
import { useT } from '../hooks/useT';
import { RefreshCw } from 'lucide-react';
import { BUNDLE_STALE_EVENT, reloadForNewBundle } from '@/lib/devBundleReload';
import { CHUNK_FAILURE_REASON, CHUNK_RECOVERED_EVENT } from '@/lib/chunkReloadGuard';
import { SystemNotice } from './System/SystemNotice';

export function DevBundleToast() {
  const tr = useT();
  const [stale, setStale] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  // What raised it: a failed chunk says so, instead of announcing a build.
  const [chunkFailed, setChunkFailed] = useState(false);

  useEffect(() => {
    const onStale = (event: Event) => {
      const reason = (event as CustomEvent<{ reason?: string } | null>).detail?.reason;
      setChunkFailed(reason === CHUNK_FAILURE_REASON);
      setStale(true);
      // A fresh signal re-surfaces the prompt even if a previous one was
      // dismissed — the bundle moved again, the user should know.
      setDismissed(false);
    };
    window.addEventListener(BUNDLE_STALE_EVENT, onStale);
    return () => window.removeEventListener(BUNDLE_STALE_EVENT, onStale);
  }, []);

  // The failed chunk loaded on a retry: a prompt that says a part of the app
  // did not load is now false. A prompt for a newer build stays.
  useEffect(() => {
    const onRecovered = () => { if (chunkFailed) setStale(false); };
    window.addEventListener(CHUNK_RECOVERED_EVENT, onRecovered);
    return () => window.removeEventListener(CHUNK_RECOVERED_EVENT, onRecovered);
  }, [chunkFailed]);

  if (!stale || dismissed) return null;

  return (
    <SystemNotice
      id="build"
      tone={chunkFailed ? 'danger' : 'info'}
      testId="bundle-stale-toast"
      icon={<RefreshCw size={14} aria-hidden="true" />}
      title={tr(chunkFailed ? 'notices.chunkFailed' : 'dev.newerBuild')}
      onDismiss={() => setDismissed(true)}
      actions={[{ label: tr('dev.reload'), testId: 'bundle-stale-reload', run: () => reloadForNewBundle() }]}
    >
      <p>{tr(chunkFailed ? 'dev.chunkFailed' : 'notices.build.why')}</p>
    </SystemNotice>
  );
}
