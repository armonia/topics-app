import type { MouseEvent } from 'react';
import { X } from 'lucide-react';
import type { LiveAgentRow } from '../../../../shared/live-work';
import { useT } from '../../hooks/useT';
import { sayToolLine } from '../../lib/doing';
import { childWork } from '../../lib/meterReading';
import { weightContext } from '../../lib/meterText';
import { STATUS_ICON, STATUS_INK } from '../../lib/statusVisual';
import { useTerminalAction, useTopicAction } from '../../state/agentActionHooks';
import { childLoaderState, useAgentsAtWork } from '../../state/childWork';
import { dismissSubAgent } from '../../state/endedSubAgents';
import { RowButton } from '../../ui/primitives/Button';
import { TimeLeft, WorkMeter } from '../Board/WorkMeter';
import { loaderActivityForAction } from '../Layout/loaderState';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { FACT_SIGNALS } from '../../lib/rowState';

const ASKS = { ...FACT_SIGNALS['needs-you'], sign: FACT_SIGNALS['needs-you'].sign! };

export const LIVE_ROW = 'flex min-w-0 flex-1 items-center gap-1.5 px-2.5 py-1 text-left text-mini hover:bg-app-hover transition-colors';
/** A row's name in the strip on the phone: two lines and all the width the row has. */
export const LIVE_NAME_PHONE = 'min-w-0 flex-1 line-clamp-2 break-words';

const STACKED_ROW = 'flex min-w-0 flex-1 items-start gap-1.5 px-2.5 py-1 text-left text-mini hover:bg-app-hover transition-colors [&>:first-child]:mt-0.5';

/**
 * One sub-agent: under the chat that launched it, and in the panel of the card it works for. A click opens it.
 *
 * `paired`: a finger's list where it is wide enough to put two on a line (`SubAgentsStrip`). A row is 44 tall
 * there, and four of them took a quarter of a tablet lying down. Half a line has the name and the time.
 */
export function SubAgentRow({ row, stacked = false, phone = false, paired = false }: {
  row: LiveAgentRow;
  /** The name on one line beside its time, and what it does under them: where the row is narrow. */
  stacked?: boolean;
  /** On a narrow screen: the time left and nothing else beside the name. */
  phone?: boolean;
  paired?: boolean;
}) {
  const tr = useT();
  const { id, name } = row;
  // A native child's id is its chat, a CLI child's its terminal: the loader plays what it is doing.
  const chatAction = useTopicAction(row.runtime === 'topics' ? id : undefined);
  const terminalAction = useTerminalAction(row.runtime === 'cli' ? id : undefined);
  // A child that closed its turn waits on its own work (agents, a command, a
  // job, an owed result): the pending loader, the same answer as its own tab
  // and its sidebar row (`childLoaderState`). Its agents work on their rows.
  const agents = useAgentsAtWork(row.runtime === 'topics' ? id : undefined);
  const glyph = childLoaderState(row.state);
  const state = row.state;
  const title = state === 'working' ? tr('subagent.busy', { name })
    : state === 'waiting' ? tr('subagent.waiting', { name })
    : state === 'awaiting' ? tr('subagent.awaiting', { name })
    : tr('subagent.ended', { name });
  const open = (e: MouseEvent) => {
    e.stopPropagation();
    // A native child has no terminal: its agentId is its chat's topic id.
    if (row.runtime === 'topics') {
      window.dispatchEvent(new CustomEvent('topics:open-topic', { detail: { topicId: id, mode: 'permanent', reveal: true } }));
    } else {
      window.dispatchEvent(new CustomEvent('topics:open-terminal-pane', { detail: { sessionId: id, name } }));
    }
  };
  // A child waiting on its own work says so: its last line is the report it
  // already gave. With agents of its own at work, it says how many.
  const preview = state === 'ended' ? row.preview || tr('livework.finished')
    : state === 'awaiting' && agents > 0 ? tr(agents === 1 ? 'topic.waitLine.agentsOne' : 'topic.waitLine.agentsMany', { n: agents })
    : state === 'awaiting' ? tr('livework.awaiting')
    : sayToolLine(tr, row.preview);
  return (
    <div data-testid="subagent-row" data-subagent-id={id} data-state={state} data-loader-state={glyph === 'ended' ? undefined : glyph} data-agents={agents || undefined} data-runtime={row.runtime} className={`flex min-w-0 items-center ${paired ? 'pointer-coarse:@lg:@max-4xl:[&_.meter-rail]:hidden pointer-coarse:@lg:@max-4xl:[&_.meter-figures]:min-w-0' : 'col-span-full'}`}>
      <RowButton onClick={open} title={title} aria-label={title} className={stacked ? STACKED_ROW : LIVE_ROW}>
        {glyph === 'working'
          ? <SparkLoader size={12} activity={loaderActivityForAction(chatAction ?? terminalAction) ?? 'think'} className="flex-shrink-0" />
          : glyph === 'waiting'
            ? <ASKS.sign size={11} aria-hidden="true" className={`${ASKS.ink} flex-shrink-0`} />
            // Not the amber «your turn» mark: nobody has to act, its own work will wake it.
            : glyph === 'pending'
              ? <SparkLoader size={12} state="pending" className="flex-shrink-0" />
              : <STATUS_ICON.ok size={11} aria-hidden="true" className={`${STATUS_INK.ok} flex-shrink-0`} />}
        {stacked ? (
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 items-baseline gap-2">
              <span data-testid="live-work-name" className={`min-w-0 flex-1 truncate ${state === 'ended' ? 'text-app-text-muted' : 'font-medium text-app-text'}`}>{name}</span>
              {state !== 'ended' && (phone
                ? <TimeLeft work={childWork(row)} />
                : <WorkMeter size="row" work={childWork(row)} context={weightContext(row.weight)} className="[&_.min-w-20]:min-w-0 @max-md:[&_.meter-rail]:hidden" />)}
            </span>
            {preview && <span data-testid="live-work-preview" className={`truncate text-app-text-secondary ${paired ? 'pointer-coarse:@lg:hidden' : ''}`}>{preview}</span>}
          </span>
        ) : (
          <>
            <span data-testid="live-work-name" className={`${phone ? LIVE_NAME_PHONE : 'max-w-[40%] min-w-0 truncate'} ${paired ? 'pointer-coarse:@lg:max-w-none pointer-coarse:@lg:flex-1' : ''} ${state === 'ended' ? 'text-app-text-muted' : 'text-app-text'}`}>{name}</span>
            {!phone && preview && <span data-testid="live-work-preview" className={`min-w-0 flex-1 truncate text-app-text-tertiary ${paired ? 'pointer-coarse:@lg:hidden' : ''}`}>{preview}</span>}
            {state !== 'ended' && (phone
              ? <TimeLeft work={childWork(row)} />
              : <WorkMeter size="row" work={childWork(row)} context={weightContext(row.weight)} className="ml-auto" />)}
          </>
        )}
      </RowButton>
      {state === 'ended' && (
        <RowButton
          data-testid="subagent-dismiss"
          onClick={(e) => { e.stopPropagation(); dismissSubAgent(id); }}
          title={tr('subagent.dismiss', { name })}
          aria-label={tr('subagent.dismiss', { name })}
          className="w-auto flex-shrink-0 rounded-full p-1 mr-1 text-app-text-muted hover:text-app-text"
        >
          <X size={11} aria-hidden="true" />
        </RowButton>
      )}
    </div>
  );
}
