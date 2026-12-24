/** The new-tab page where a browser pane mounts it (see `lib/newTabChunk`). */
import { useState, type ComponentProps } from 'react';
import { loadedNewTabPage, loadNewTabPage, newTabPageFailure } from '../../lib/newTabChunk';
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
