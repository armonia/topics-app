/**
 * WHAT SHOWS IN A NATIVE PANE UNTIL ITS FIRST PAGE.
 *
 * The native view is born see-through and gets its white ground when a page
 * arrives (`browser_identity.rs`), so whatever this draws is what the person
 * sees in between: the app's ground, and where the pane is going. It stays under
 * the view, which covers it on its own; nothing here has to know the instant the
 * page was drawn.
 *
 * Only for the FIRST page. Later loads keep the page that is there on screen.
 */
import { useEffect, useState } from 'react';
import { BrowserPageWait } from './BrowserPageWait';
import type { NativeBrowserHandle } from './browserDevTypes';
import { firstPageNext, firstPageStart } from './firstPage';

/** A page that comes sooner replaces the ground directly: a spinner on screen
 *  for a tenth of a second reads as one more flash. */
const QUIET_MS = 300;

export function NativePageWait({ browser }: { browser: NativeBrowserHandle }) {
  const { url, loading, title, viewId } = browser;
  const heard = { viewId, loading, title };
  const [state, setState] = useState(() => firstPageStart(heard));
  const next = firstPageNext(state, heard);
  if (next !== state) setState(next);

  if (url === '' || next.arrived) return null;
  // Keyed by the address: a different one starts its own count.
  return <Waiting key={url} url={url} failed={!!browser.navError} />;
}

function Waiting({ url, failed }: { url: string; failed: boolean }) {
  const [since] = useState(() => Date.now());
  const [quiet, setQuiet] = useState(true);
  useEffect(() => {
    const speak = setTimeout(() => setQuiet(false), QUIET_MS);
    return () => clearTimeout(speak);
  }, []);
  if (quiet || failed) return <div className="absolute inset-0 bg-app-bg" data-testid="browser-native-ground" />;
  return <BrowserPageWait url={url} loadingSince={since} error={null} onRetry={() => {}} />;
}
