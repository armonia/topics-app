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
import { useEffect, useRef, useState } from 'react';
import { BrowserPageWait } from './BrowserPageWait';
import type { NativeBrowserHandle } from './browserDevTypes';

/** A page that comes sooner replaces the ground directly: a spinner on screen
 *  for a tenth of a second reads as one more flash. */
const QUIET_MS = 300;

/** The first page is here: a load was seen to end, or the page said its title. */
export function firstPageArrived(sawLoading: boolean, loading: boolean, title: string): boolean {
  return (sawLoading && !loading) || title !== '';
}

export function NativePageWait({ browser }: { browser: NativeBrowserHandle }) {
  const { url, loading, title, viewId } = browser;
  const [arrived, setArrived] = useState(false);
  const [since, setSince] = useState<number | null>(null);
  const [quiet, setQuiet] = useState(true);
  const sawLoading = useRef(false);

  useEffect(() => {
    sawLoading.current = false;
    setArrived(false);
  }, [viewId]);
  useEffect(() => {
    if (loading) sawLoading.current = true;
    if (firstPageArrived(sawLoading.current, loading, title)) setArrived(true);
  }, [loading, title]);

  const waiting = url !== '' && !arrived;
  useEffect(() => {
    if (!waiting) return;
    setSince(Date.now());
    setQuiet(true);
    const speak = setTimeout(() => setQuiet(false), QUIET_MS);
    return () => clearTimeout(speak);
  }, [waiting, url]);

  if (!waiting) return null;
  if (quiet || browser.navError) return <div className="absolute inset-0 bg-app-bg" data-testid="browser-native-ground" />;
  return <BrowserPageWait url={url} loadingSince={since} error={null} onRetry={() => {}} />;
}
