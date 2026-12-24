/** The field where it is mounted: in a browser pane and over the page (see `lib/newTabChunk`). */
import { useEffect, useState, type ComponentProps } from 'react';
import type { FieldOver } from '../Shared/FieldOver';
import { loadedFieldOver, loadedNewTabPage, loadNewTabPage, newTabPageFailure } from '../../lib/newTabChunk';
import type { NewTabPage } from './NewTabPage';
import { NewTabGate } from './NewTabWaiting';

type Props = ComponentProps<typeof NewTabPage>;

const isReady = () => !!loadedNewTabPage();

export function NewTab(props: Props) {
  return (
    <NewTabGate isReady={isReady} load={loadNewTabPage} seat={props.seat} projectPath={props.projectPath} active={props.active ?? true}>
      <Loaded {...props} />
    </NewTabGate>
  );
}

function Loaded(props: Props) {
  const [{ Page }] = useState(() => ({ Page: loadedNewTabPage() }));
  // To the pane's boundary, which offers to load again.
  if (!Page) throw newTabPageFailure();
  return <Page {...props} />;
}

/** Over the page there is nothing to wait with: it opens once it is here. */
export function FieldOverHost(props: ComponentProps<typeof FieldOver>) {
  const [{ Over, failed }, setLoaded] = useState<{ Over: typeof FieldOver | null; failed?: boolean }>(() => ({ Over: loadedFieldOver() }));
  useEffect(() => {
    if (Over) return;
    let gone = false;
    loadNewTabPage().then(
      () => { if (!gone) setLoaded({ Over: loadedFieldOver() }); },
      () => { if (!gone) setLoaded({ Over: null, failed: true }); },
    );
    return () => { gone = true; };
  }, [Over]);
  // To the nearest boundary, which offers to load again.
  if (failed) throw newTabPageFailure();
  return Over && <Over {...props} />;
}
