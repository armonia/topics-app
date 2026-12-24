/** The new-tab page where a browser pane mounts it (see `lib/newTabChunk`). */
import { useEffect, useState, type ComponentProps } from 'react';
import { loadedNewTabPage, loadNewTabPage } from '../../lib/newTabChunk';
import type { NewTabPage } from './NewTabPage';

export function NewTab(props: ComponentProps<typeof NewTabPage>) {
  const [state, setState] = useState<{ failed?: unknown }>({});
  const Page = loadedNewTabPage();
  useEffect(() => {
    if (loadedNewTabPage()) return;
    let gone = false;
    loadNewTabPage().then(() => { if (!gone) setState({}); }, (failed: unknown) => { if (!gone) setState({ failed }); });
    return () => { gone = true; };
  }, []);
  // To the pane's boundary, which offers to load again.
  if (state.failed && !Page) throw state.failed;
  return Page ? <Page {...props} /> : <div className="min-h-0 flex-1 bg-app-bg" data-testid="new-tab-loading" />;
}
