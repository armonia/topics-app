import { useCallback, useEffect, useRef, useState } from 'react';
import { useAnchorWidth } from '../../hooks/useAnchorWidth';
import { useT } from '../../hooks/useT';
import { NO_DRAG_REGION } from '../../lib/shell/dragRegion';
import { noticeActions, useNotices } from '../../state/notices';
import { Menu } from '../Shared/Menu';
import { RowButton } from '@/ui/primitives/Button';

const { setLine, setPanel } = noticeActions;

/**
 * THE ONE PLACE OF THE SYSTEM NOTICES: at the foot of the column, right over the
 * person's own button, outside the scroll. At rest there is nothing and no gap.
 * One line, the gravest notice, and «+2» when others wait behind it; a press
 * opens them all above the line. On the phone the same bar stands over the
 * buttons, and with the column folded under the panes; in a chat it is a sign of the
 * panel over the field (`ChatStatusPanel`), which it would cover.
 */
export function SystemNoticeBar({ floating = false, sign = false }: { /** Over a list with no ground behind: the raised glass of the bar's buttons. */ floating?: boolean; /** Its glyph alone, among the figures of a chat's panel on the phone. */ sign?: boolean }) {
  const tr = useT();
  const entries = useNotices((s) => s.entries);
  const open = useNotices((s) => s.open);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [bar, setBar] = useState<HTMLButtonElement | null>(null);
  const across = useAnchorWidth(bar);
  const holdBar = useCallback((el: HTMLButtonElement | null) => { anchorRef.current = el; setBar(el); }, []);
  // Taken away (the keyboard is up, the column folds), the bar does not come back with its box open.
  useEffect(() => () => noticeActions.setOpen(false), []);
  if (entries.length === 0) return null;
  const more = entries.length - 1;
  return (
    <>
      <RowButton
        ref={holdBar}
        {...NO_DRAG_REGION}
        data-testid="system-notice"
        data-tone={entries[0]!.tone}
        data-more={more || undefined}
        data-floating={floating || undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => noticeActions.setOpen(!open)}
        data-sign={sign || undefined}
        className={sign ? 'notice-sign tap-expand-y' : 'system-notice edge-lit'}
      >
        <span ref={setLine} className="contents" />
        {more > 0 && !sign && <span data-testid="system-notice-more" title={tr('notices.more', { n: more })} className="flex-none rounded-full bg-app-text/10 px-1.5 text-mini font-semibold tabular-nums">+{more}</span>}
      </RowButton>
      <Menu open={open} anchorRef={anchorRef} onClose={() => noticeActions.setOpen(false)} role="dialog" width={{ sidebar: across }} testId="system-notice-panel" ariaLabel={tr('notices.title')}>
        <div ref={setPanel} className="flex flex-col" />
      </Menu>
    </>
  );
}
