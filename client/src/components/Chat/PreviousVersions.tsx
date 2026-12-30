/**
 * The older wordings of a report, behind the message's menu (CHAT-REWRITE-01,
 * `rewrittenReport.ts`): a button in the toolbar, and above the new report the
 * old ones as they were, each with the line of the check that asked again.
 * They open where the new one is, closed until asked for.
 */
import { useContext, useEffect, useRef } from 'react';
import { History } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { useFindFocusOnText } from '../../state/chatFindFocus';
import { setPreviousVersionsOpen, usePreviousVersionsOpen } from '../../state/previousVersions';
import { Button } from '../../ui/primitives/Button';
import { MessageContent } from '../MessageContent';
import { DisclosureBody } from './DisclosureBody';
import { HookNudgeLine } from './HookNudgeLine';
import type { ReplacedReport } from './rewrittenReport';
import { useDisclosureToggle } from './transcriptDisclosure';
import { TranscriptRowResizeContext } from './transcriptRowResize';

export function PreviousVersionsButton({ messageId, count, className }: { messageId: string; count: number; className: string }) {
  const tr = useT();
  const open = usePreviousVersionsOpen(messageId);
  const disclose = useDisclosureToggle();
  const button = useRef<HTMLButtonElement>(null);
  const toggle = () => {
    // The old words open above the new report: it is the report that must stay
    // where the reader has it, so it is what the transcript holds. The report's
    // own box, not the empty marker before it: the paragraph's margin passes
    // through the marker and left it 3-4 px above the words.
    disclose(button.current?.closest('[data-row-body]')?.querySelector('[data-report-start] + *'));
    setPreviousVersionsOpen(messageId, !open);
  };
  const label = tr(open ? 'chat.message.hidePrevious' : count > 1 ? 'chat.message.showPreviousMany' : 'chat.message.showPrevious');
  return (
    <Button variant="ghost" testId="previous-versions-toggle" pressed={open} title={label} buttonRef={button} onClick={toggle} className={`!px-0 ${className}`}>
      <History size={14} aria-hidden="true" />
      <span className="sr-only">{label}</span>
    </Button>
  );
}

export function PreviousVersions({ messageId, versions }: { messageId: string; versions: readonly ReplacedReport[] }) {
  const tr = useT();
  const onRowResize = useContext(TranscriptRowResizeContext);
  const open = usePreviousVersionsOpen(messageId);
  // The chat's finder reads every row, the replaced ones included: a result in
  // one of them opens it.
  const found = useFindFocusOnText(versions.flatMap((v) => [v.messageId, v.nudgeId]));
  useEffect(() => {
    if (found) setPreviousVersionsOpen(messageId, true);
  }, [found, messageId]);

  return (
    <>
    <DisclosureBody open={open} testId="previous-versions" className="ml-2.25 mb-2 pl-3 border-l border-app-border/50 text-app-text-secondary" onMotion={onRowResize ?? undefined}>
      {() => (
        <>
          <div className="text-mini text-app-text-muted mb-1">
            {tr(versions.length > 1 ? 'chat.message.previousMany' : 'chat.message.previous')}
          </div>
          {versions.map((v) => (
            <div key={v.messageId} data-testid="previous-version" data-replaced-id={v.messageId}>
              <MessageContent content={v.text} role="assistant" blocks={[{ kind: 'text', text: v.text }]} />
              <HookNudgeLine attempt={v.nudge.attempt} firstLine={v.nudge.firstLine} content={v.nudge.content} />
            </div>
          ))}
        </>
      )}
    </DisclosureBody>
    <div data-report-start />
    </>
  );
}
