/**
 * WHICH VERSION IS RUNNING, and the two ways out of it: reload and restart.
 * Read by the Version level of the user menu and by the Help section of the
 * Settings page, so both answer «which version» the same way.
 */
import { useCallback, useEffect, useState } from 'react';
import { ageText } from '../../../shared/duration';
import { getVersion, relaunch, reloadAllWindows } from '../lib/shell/app';
import { isDesktop } from '../lib/shell';
import { apiFetch } from '../lib/shell/net';
import { bundleDrift } from '../components/Sidebar/bundleDrift';
import { useServiceWorkerUpdate } from './useServiceWorkerUpdate';

declare const __APP_VERSION__: string;
declare const __BUILD_TIME__: string;
declare const __BUILD_SHA__: string;

// In dev it tracks Vite's HMR socket (any module, not just this one); in the
// desktop app `import.meta.env.DEV` is false even while you are working on it,
// so there the build timestamp is the only signal a local `vite build` landed,
// and that is exactly the question the chip answers.
let lastUpdateTime = typeof __BUILD_TIME__ !== 'undefined' ? __BUILD_TIME__ : new Date().toISOString();
if (import.meta.env.DEV) {
  lastUpdateTime = new Date().toISOString();
  try {
    const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
    const socket = new WebSocket(`${protocol}://${location.host}`, 'vite-hmr');
    socket.addEventListener('message', (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.type === 'update') {
          lastUpdateTime = new Date().toISOString();
          window.dispatchEvent(new CustomEvent('hmr-update'));
        }
      } catch { /* a frame we do not understand is not a code change */ }
    });
  } catch { /* no dev server to listen to */ }
}

function useLastChangeTime(): string {
  const [time, setTime] = useState(lastUpdateTime);
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const handler = () => setTime(new Date().toISOString());
    window.addEventListener('hmr-update', handler);
    return () => window.removeEventListener('hmr-update', handler);
  }, []);
  return time;
}

/** How long ago the bundle changed: the chip has room for a figure and its unit. */
const changeAge = (iso: string): string => ageText(Date.now() - Date.parse(iso)) || iso;

/** `devReload`: the server's own word that it hot-delivers the bundle (`useSystemStatus`). */
export function useAppVersion(devReload: boolean | undefined) {
  const [shellVersion, setShellVersion] = useState('');
  const [serverVersion, setServerVersion] = useState('');
  const [restarting, setRestarting] = useState(false);
  const lastChange = useLastChangeTime();
  const { updateAvailable } = useServiceWorkerUpdate();

  // In the desktop app the shell knows its own version, and an auto-update may
  // have changed it after this bundle was built: ask, and fall back on the
  // baked one only if it does not answer.
  useEffect(() => {
    let alive = true;
    void getVersion().then((v) => { if (alive && v) setShellVersion(v); }).catch(() => {});
    // `/api/version` re-reads package.json, so it is the truth right after a
    // bump, while the baked constant is frozen at build time. The chip follows
    // the CLIENT, which is what a deploy moves.
    void apiFetch('/api/version', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { version?: string } | null) => { if (alive && d?.version) setServerVersion(d.version); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const baked = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '';
  const isDev = import.meta.env.DEV;

  /** Drops the cached bundle and reads the interface again. */
  const reload = useCallback(async () => {
    setRestarting(true);
    try {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
      const reg = await navigator.serviceWorker?.getRegistration();
      if (reg) {
        await reg.update();
        if (reg.waiting) reg.waiting.postMessage('SKIP_WAITING');
      }
    } catch { /* a cache that will not clear is not a reason to skip the reload */ }
    void reloadAllWindows();
  }, []);

  /** The desktop app quits and opens again; a browser can only reload. */
  const restart = useCallback(async () => {
    setRestarting(true);
    if (isDesktop) {
      try { await relaunch(); return; } catch { /* fall through to the web path */ }
    }
    await reload();
  }, [reload]);

  return {
    // DERIVED, not synchronised: the server answer wins when it arrives.
    version: serverVersion || baked,
    shellVersion,
    drift: bundleDrift(baked, serverVersion, { hmr: isDev }),
    // A development INSTALL is a fact about the machine, not about the build:
    // the desktop app always runs a built bundle, so `isDev` alone would answer
    // «no» on the very machine that rebuilds Topics all day.
    devInstall: isDev || !!devReload,
    hmrAge: isDev && lastChange ? changeAge(lastChange) : undefined,
    buildIso: typeof __BUILD_TIME__ !== 'undefined' ? __BUILD_TIME__ : '',
    buildSha: typeof __BUILD_SHA__ !== 'undefined' ? __BUILD_SHA__ : '',
    /** A service worker holds a newer bundle, waiting. */
    updateAvailable,
    restarting,
    reload,
    restart,
  };
}
