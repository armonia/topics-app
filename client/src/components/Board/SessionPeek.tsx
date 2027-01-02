import { useEffect, useLayoutEffect, useState, type RefObject } from 'react';
import { DISPATCH_CHIP, type LiveUsage } from './constants';
import { useUsageText } from '../../state/quotaRate';
import { fmtLive, fmtTok } from './format';
import { sayLine } from '../../lib/doing';
import { boardApi, type TaskSessionPeek } from '../../lib/board';
import { useT } from '../../hooks/useT';
import { Menu } from '../Shared/Menu';
import '../../lib/i18n-card-words';

interface SessionPeekProps {
  taskId: string;
  open: boolean;
  live?: LiveUsage;
  /** The card it hangs from. Without it the peek is a row of the card's menu. */
  anchorRef?: RefObject<HTMLElement | null>;
}

export function SessionPeek({ taskId, open, live, anchorRef }: SessionPeekProps) {
  const tr = useT();
  const usageText = useUsageText();
  const [peek, setPeek] = useState<TaskSessionPeek | null>(null);
  const [now, setNow] = useState<number | null>(null);
  // As wide as the card it hangs from, in a column of the board and on the phone alike.
  const [cardWidth, setCardWidth] = useState(0);

  useLayoutEffect(() => {
    const card = anchorRef?.current;
    if (!open || !card) return;
    const measure = () => setCardWidth(card.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(card);
    return () => observer.disconnect();
  }, [open, anchorRef]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    const refresh = () => {
      setNow(Date.now());
      void boardApi.sessionPeek(taskId).then((next) => { if (alive) setPeek(next); }).catch(() => {});
    };
    refresh();
    const timer = setInterval(refresh, 1200);
    return () => { alive = false; clearInterval(timer); };
  }, [open, taskId]);

  if (!open && !anchorRef) return null;
  const age = peek?.since && now !== null ? fmtLive(now - Date.parse(peek.since)) : null;
  const cost = usageText({ listCents: peek?.costCents });
  const stateKey = peek ? DISPATCH_CHIP[peek.state]?.textKey : null;
  const content = (
    <>
      <div className="flex items-center gap-2 font-medium text-app-text-heading">
        <span>{stateKey ? tr(stateKey) : peek ? tr('board.sessionPeek.stateUnknown') : tr('board.sessionPeek.loading')}</span>
        {age && <span className="text-app-text-muted">{tr('board.sessionPeek.duration', { age })}</span>}
        {cost && <span className="ml-auto text-app-text-muted">{cost}</span>}
        {peek?.tokens != null && <span className="text-app-text-muted">{fmtTok(peek.tokens)} {tr('board.sessionPeek.tokens')}</span>}
      </div>
      {(live?.lastTool || peek?.tool) && <p data-testid="task-session-peek-tool" className="mt-1 truncate text-app-text-muted">{live?.lastTool ? sayLine(tr, live.lastTool.name, live.lastTool.input) : sayLine(tr, peek?.tool ?? '', null)}</p>}
      {peek?.lines.map((line, index) => <p key={`${index}-${line}`} data-testid="task-session-peek-line" className="mt-1 break-words text-app-text">{line}</p>)}
      {!peek?.lines.length && <p className="mt-1 text-app-text-muted">{tr('board.sessionPeek.noMessage')}</p>}
    </>
  );
  if (!anchorRef) {
    return (
      <aside data-testid="task-session-peek" className="mb-2 rounded-md border border-app-border bg-surface p-2.5 text-compact leading-4 shadow-xl">
        {content}
      </aside>
    );
  }
  return (
    <Menu
      open={open}
      anchorRef={anchorRef}
      onClose={() => {}}
      gap={8}
      // It says something about the card under the pointer: it takes no focus,
      // closes no other panel and is never a sheet. The card closes it when the
      // pointer or the focus leaves: a dismissable one ate the next click, so
      // «Approva» pressed right after the card did nothing.
      role="tooltip"
      dismissable={false}
      unmanagedFocus
      restoreFocus={false}
      exclusive={false}
      sheet="none"
      shrinks
      bare
      width={{ card: cardWidth }}
      testId="task-session-peek"
      dataAttrs={{ 'data-session-peek-anchor': taskId }}
      className="max-h-55 overflow-y-auto p-2.5 text-compact leading-4"
    >
      {content}
    </Menu>
  );
}
