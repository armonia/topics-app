/**
 * THE PHONE'S LOAD DOT: how loaded the Mac is, on the profile door, and the
 * alarm when the transport is down or the data carries a notice.
 *
 * The desktop card wore the same reading as a laptop glyph until 23/12, when
 * it was asked to go: there the figures beside the name are enough, the Mac's
 * own load is in the menu's performance level, and a lost connection has its
 * row at the foot of the column (`ConnectionStatusRow`). The sampling both
 * surfaces need lives in `useLoadSampler`.
 */
// RELATIVE, NOT `@/`: this component is MOUNTED by a unit test
// (`TopicsLoadDot.test.tsx`) and `bun test` does not resolve the alias.
import { useT } from '../../hooks/useT';
import { useLoadSampler } from '../../hooks/useLoadSampler';
import { addCatalogue } from '../../lib/i18n';
import SYSTEM_ROW_IT from '../../lib/i18n-system-row-it';
import SYSTEM_ROW_EN from '../../lib/i18n-system-row-en';
import { busyDotColor, busyTone } from '../../lib/machineBusy';
import { macFigure } from './loadFigures';

addCatalogue('it', SYSTEM_ROW_IT);
addCatalogue('en', SYSTEM_ROW_EN);

/** The offline alarm's ink: it outranks the load's own colour. */
const ALARM_INK = 'var(--warning, #f59e0b)';

export function TopicsLoadDot({ hidden = false, alarm = false }: {
  /** Covered by the window commands (Tauri, menu open): kept in the DOM, made
   *  invisible. Unmounting it resized the trigger row at the click. */
  hidden?: boolean;
  /** Something that cannot wait behind a gesture: WS down, or a data notice. */
  alarm?: boolean;
} = {}) {
  const tr = useT();
  const load = useLoadSampler();
  const { livello: level, misurato: measured } = load;
  const tone = busyTone(measured ? level * 100 : null);
  // The sentence says which axis set the number and what the colours mean.
  const title = macFigure(load, tr).label;

  return (
    <span
      // `connection-status`, because that is what this dot now answers for.
      // The name comes from the status-bar button that used to live at the foot
      // of the column; the bar moved into the «Topics» menu on 2026-08-31 and
      // the handle could not follow it behind a gesture — half the E2E suite
      // reads it to know the app is up.
      data-testid="connection-status"
      data-load-dot="true"
      // The level travels as an attribute so a test can read the state without
      // sampling a pixel and reverse engineering a hue.
      data-load={level.toFixed(2)}
      data-tone={tone}
      data-measured={measured ? 'true' : 'false'}
      data-alarm={alarm || undefined}
      title={title}
      // `flex-shrink-0`: the title next to it truncates, this does not. A dot
      // that shrinks is a dot that becomes an artefact.
      className={`ml-0.5 h-2 w-2 flex-shrink-0 rounded-full ${alarm ? 'animate-pulse' : ''} ${hidden ? 'invisible' : ''}`}
      style={{
        // Unmeasured is not painted as calm: an outline says "no reading" where
        // a green fill would say "all good", and those are different facts.
        // The alarm OVERRIDES the load tint: "you are offline" outranks "the
        // machine is busy", and painting both on one dot would mean neither.
        backgroundColor: alarm ? ALARM_INK : busyDotColor(tone),
        boxShadow: alarm || measured ? undefined : 'inset 0 0 0 1px var(--text-muted)',
      }}
    />
  );
}

