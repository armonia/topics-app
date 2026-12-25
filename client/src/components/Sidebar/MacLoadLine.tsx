/**
 * THE MAC'S LOAD ON THE PHONE, IN WORDS: the dot and what it means, at the head
 * of the Profile pane. Until 25/12 the dot alone sat on the face of the Profile
 * door, where it read as something about the person. A lost connection is not
 * here: it has its own row over the doors (`ConnectionStatusRow`).
 */
// Relative imports, not `@/`: a unit test mounts this and `bun test` does not resolve the alias.
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import SYSTEM_ROW_IT from '../../lib/i18n-system-row-it';
import SYSTEM_ROW_EN from '../../lib/i18n-system-row-en';
import { busyDotColor } from '../../lib/machineBusy';
import { useLoad } from '../../state/systemLoad';
import { macFigure } from './loadFigures';

addCatalogue('it', SYSTEM_ROW_IT);
addCatalogue('en', SYSTEM_ROW_EN);

export function MacLoadLine() {
  const tr = useT();
  const { tone, label } = macFigure(useLoad(), tr);
  const [words, scale] = label.split('\n');
  return (
    <p data-testid="connection-status" data-tone={tone} title={scale} className="flex items-center gap-2 text-mini text-app-text-secondary">
      <span
        aria-hidden="true"
        className="h-2 w-2 flex-shrink-0 rounded-full"
        // Not measured is an outline: a green fill would say «all good».
        style={{ backgroundColor: busyDotColor(tone), boxShadow: tone === 'unknown' ? 'inset 0 0 0 1px var(--text-muted)' : undefined }}
      />
      {words}
    </p>
  );
}
