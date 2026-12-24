/** The new-tab page where a browser pane mounts it (see `lib/newTabChunk`). */
import { useEffect, useState, type ComponentProps } from 'react';
import { loadedNewTabPage, loadNewTabPage } from '../../lib/newTabChunk';
import type { NewTabPage } from './NewTabPage';

export function NewTab(props: ComponentProps<typeof NewTabPage>) {
  // Read once per mount: already here when the app has been idle, so the first
  // frame is the page itself.
  const [{ Page, failed }, setLoaded] = useState<{ Page: ReturnType<typeof loadedNewTabPage>; failed?: unknown }>(() => ({ Page: loadedNewTabPage() }));
  useEffect(() => {
    if (Page) return;
    let gone = false;
    loadNewTabPage().then(
      () => { if (!gone) setLoaded({ Page: loadedNewTabPage() }); },
      (error: unknown) => { if (!gone) setLoaded({ Page: null, failed: error }); },
    );
    return () => { gone = true; };
  }, [Page]);
  // To the pane's boundary, which offers to load again.
  if (failed) throw failed;
  return Page ? <Page {...props} /> : <div className="min-h-0 flex-1 bg-app-bg" data-testid="new-tab-loading" />;
}
