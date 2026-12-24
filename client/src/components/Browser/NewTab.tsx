/** The field where it is mounted: in a browser pane and over the page (see `lib/newTabChunk`). */
import { createElement, useEffect, useState, type ComponentProps } from 'react';
import { loadedFieldOver, loadedNewTabPage, loadNewTabPage } from '../../lib/newTabChunk';
import type { NewTabPage } from './NewTabPage';
import type { FieldOver } from '../Shared/FieldOver';

type Read<T> = { (): T | null };

/** What `read` gives, now or once the chunk is here. */
function useLoaded<T>(read: Read<T>) {
  // Read once per mount: already here when the app has been idle, so the first
  // frame is the field itself.
  const [{ value, failed }, setLoaded] = useState<{ value: T | null; failed?: unknown }>(() => ({ value: read() }));
  useEffect(() => {
    if (value) return;
    let gone = false;
    loadNewTabPage().then(
      () => { if (!gone) setLoaded({ value: read() }); },
      (error: unknown) => { if (!gone) setLoaded({ value: null, failed: error }); },
    );
    return () => { gone = true; };
  }, [value, read]);
  // To the nearest boundary, which offers to load again.
  if (failed) throw failed;
  return value;
}

export function NewTab(props: ComponentProps<typeof NewTabPage>) {
  const Page = useLoaded(loadedNewTabPage);
  // A loaded component is the same one at every render: `createElement`, or the lint takes it for a new one.
  return Page ? createElement(Page, props) : <div className="min-h-0 flex-1 bg-app-bg" data-testid="new-tab-loading" />;
}

export function FieldOverHost(props: ComponentProps<typeof FieldOver>) {
  const Over = useLoaded(loadedFieldOver);
  return Over && createElement(Over, props);
}
