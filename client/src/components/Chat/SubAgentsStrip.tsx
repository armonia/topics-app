import '../../lib/chatWorkWords';
import { memo, useState } from 'react';
import { AlarmClock, Bot, ExternalLink, Server, Square, SquareTerminal } from 'lucide-react';
import { useLayoutMobile } from '../../hooks/useMobile';
import { useT } from '../../hooks/useT';
import { scriptsApi } from '../../lib/api';
import { useToast } from '../Shared/Toast';
import { listenLabel, listenUrl, reachableFromNetwork } from '../../../../shared/background-work';
import type { LiveCommandRow, LiveWorkRow } from '../../../../shared/live-work';
import { useDismissedSubAgents } from '../../state/endedSubAgents';
import { useLiveWork, visibleRows } from '../../state/liveWork';
import { CHAT_STRIP_NEUTRAL } from '../../lib/chatStripStyles';
import { STATUS_INK } from '../../lib/statusVisual';
import { openLink, isExternalLinkGesture } from '../../lib/openLink';
import { DisclosureBody } from './DisclosureBody';
import { ProcessTail } from './LiveShellTail';
import { useDisclosureToggle } from './transcriptDisclosure';
import { LIVE_NAME_PHONE, LIVE_ROW, SubAgentRow } from './SubAgentRow';
import { useSubagentResultIds } from './subagentResult';

/**
 * WHAT WORKS NOW FOR THIS CHAT, one row each, at the end of the transcript (chat-live-work):
 * the sub-agents it spawned that are working or waiting for their prompt
 * (native and CLI), and the processes it runs (`run_command`, a `run_script`
 * of its agent), each with the line it is on. The rows come from the server
 * (`state/liveWork.ts`); no rows, no strip.
 *
 * On 07/10 the Prince of Persia chat showed three sub-agents ended hours before
 * and nothing of the 58 minutes Muse was working, which is what the person was
 * waiting on. So an ended sub-agent stays one minute with its check, then
 * leaves, and a command is a row like a sub-agent.
 *
 * A row opens what it is: a CLI child's terminal, a native child's chat, and a
 * command its live log, right there, as an accordion: the tail its card in the
 * transcript shows (`ProcessTail`, from the process registry), with the row's
 * «Open» (a server's address) and «Stop». On 08/10 the row first docked a
 * second log over the strip, another widget next to the card the agent already
 * had; then it opened that card, wherever it was in the history («they open
 * where they were opened»: a server started the day before is at the top of
 * it). One log is open at a time, and a second click on its row closes it.
 *
 * The log unrolls UNDER its row, as any accordion, and is drawn as the row's
 * own content: indented under its name, on the row's surface, a line from the
 * row's icon down its side. On 08/10 it opened above the row as the other
 * strips do (`DockedStripPanel`), boxed like a terminal: «it opens above, not
 * below», «you can't tell it belongs to that row». A reader at the bottom
 * stays at the bottom (the transcript's hold keeps the bottom, `atEnd`): the
 * log comes into sight above the composer, and closing it gives the view back
 * where it was. A reader further up keeps the row under the pointer, open and
 * shut. The log scrolls back to the first line the registry has, and a reader
 * gone up in it is left there while new lines arrive (`LiveShellTail`).
 *
 * A command that ends with its log open keeps its row, in its place and
 * without «Open» and «Stop», until the log is closed: its end is what one
 * opened it to read. Its own «Stop» closes it, and the row leaves as before.
 *
 * The alarm clock next to the name says that the command's end wakes the chat.
 * It is a sign, not a control: part of the row's label, no hover or focus of
 * its own, its tooltip saying what it means. Alone between «Open» and «Stop» it
 * looked like a third button («maybe it isn't a button», 08/10).
 *
 * NO CAP ON THE ROWS. Docked over the composer they stopped at 7.5rem and
 * scrolled inside it; in the transcript the strip scrolls with the chat, and
 * the cap was a scroller inside the scroller. Lifted to open a log, it showed
 * the rows it hid under the row clicked: on the Prince of Persia chat (08/10,
 * six commands) the reader at the bottom ended 27 px above it, and the chat
 * stopped following its new messages.
 *
 * A command is also where it stops («Stop», the Processes panel's route) and
 * where it says that its end will wake the chat. Both used to be two more
 * rows under the transcript, the background line and a server's row
 * (BGVIS-07/08), which named the same commands a second time: on 07/10 the
 * Prince of Persia chat showed Muse and the clip server twice. The background
 * line keeps the CLI's own work (a background Bash, a Monitor, an Agent),
 * which no row here lists.
 *
 * ON THE PHONE a row is its name, on two lines, and the time left (a command
 * has no estimate: its name alone). In one line the name had 40% of 375px and
 * the last line two words. What the row drops is in what it opens: a
 * sub-agent's chat or terminal, and under a command its address, «Open»,
 * «Stop» and the log.
 *
 * Every click stops at the row: the chat panel around the strip focuses ITSELF
 * on click (`ChatPanel` onClick={onFocus}), and left to bubble that focus
 * landed after the terminal's and took the front back.
 */

/** An open command's row and its log, one surface. */
const OPEN_ROW = 'bg-app-hover/70';
const SIDE_BUTTON = 'flex flex-shrink-0 items-center gap-1 rounded px-1.5 py-0.5 mr-1 text-mini text-app-text-secondary hover:bg-app-hover hover:text-app-text';

function CommandRow({ row, phone, open, ended, onToggle, onStop }: {
  row: LiveCommandRow;
  phone: boolean;
  open: boolean;
  /** Its command is over: the row is still here only for its open log. */
  ended: boolean;
  onToggle: (anchor: HTMLElement) => void;
  onStop: () => void;
}) {
  const tr = useT();
  const toast = useToast();
  const [stopping, setStopping] = useState(false);
  // The server puts the page first when the command serves more than one port.
  const first = row.listen[0];
  const url = first && !ended ? listenUrl(first) : '';
  const title = tr('livework.logTitle', { name: row.name });
  const wakes = tr('chat.background.wakes');
  // The row leaves once the server sees the process end; until then its Stop stays pressed.
  const stop = async () => {
    setStopping(true);
    onStop();
    try { await scriptsApi.stop(row.id); } catch { toast.error(tr('livework.stopFailed', { name: row.name })); setStopping(false); }
  };
  const logId = `live-command-log-${row.id}`;
  // Inside the button, the sign's own label is hidden by the button's: it describes the button instead.
  const wakesId = row.wakes && !ended ? `live-command-wakes-${row.id}` : undefined;
  const wakesSign = wakesId && (
    <span id={wakesId} data-testid="live-work-wakes" role="img" aria-label={wakes} title={wakes} className="flex flex-shrink-0 cursor-default text-app-text-tertiary">
      <AlarmClock size={10} aria-hidden="true" />
    </span>
  );
  const address = first && !ended && <span data-testid="live-work-address" className="flex-shrink-0 tabular-nums text-app-text-secondary">{row.listen.map(listenLabel).join(', ')}</span>;
  const lan = first && !ended && row.listen.some(reachableFromNetwork) && (
    <span data-testid="live-work-lan" title={tr('chat.service.lanTitle')} className="flex-shrink-0 rounded px-1 bg-amber-500/10 text-amber-600 dark:text-amber-400">
      {tr('chat.service.lan')}
    </span>
  );
  const actions = (
    <>
      {url && (
        <button
          type="button"
          data-testid="live-work-open"
          className={SIDE_BUTTON}
          title={tr('chat.service.openTitle', { url })}
          onClick={(e) => { e.stopPropagation(); openLink(url, { external: isExternalLinkGesture(e), origin: e.currentTarget }); }}
        >
          <ExternalLink className="h-3 w-3" aria-hidden="true" />{tr('chat.service.open')}
        </button>
      )}
      {!ended && (
        <button
          type="button"
          data-testid="live-work-stop"
          className={`${SIDE_BUTTON} disabled:opacity-50`}
          disabled={stopping}
          title={tr('livework.stopTitle', { name: row.name })}
          onClick={(e) => { e.stopPropagation(); void stop(); }}
        >
          <Square className="h-3 w-3" aria-hidden="true" />{tr('chat.service.stop')}
        </button>
      )}
    </>
  );
  return (
    <div data-testid="live-command-row" data-process-id={row.id} data-open={open ? 'true' : 'false'} className={`col-span-full ${open ? OPEN_ROW : ''}`}>
      <div className="flex min-w-0 items-center" title={row.command}>
        <button type="button" aria-expanded={open} aria-controls={open ? logId : undefined} aria-label={title} aria-describedby={phone ? undefined : wakesId} onClick={(e) => { e.stopPropagation(); onToggle(e.currentTarget); }} className={LIVE_ROW}>
          {first
            ? <Server size={11} aria-hidden="true" className={`${STATUS_INK.ok} flex-shrink-0`} />
            : <SquareTerminal size={11} aria-hidden="true" className="text-app-text-secondary flex-shrink-0" />}
          <span data-testid="live-work-name" className={`${phone ? LIVE_NAME_PHONE : 'max-w-[40%] flex-shrink-0 truncate'} text-app-text`}>{row.name}</span>
          {!phone && wakesSign}
          {!phone && address}
          {!phone && lan}
          {!phone && !ended && <span data-testid="live-work-preview" className="min-w-0 flex-1 truncate font-mono text-app-text-tertiary">{row.preview}</span>}
        </button>
        {!phone && actions}
      </div>
      {/* Under its row, indented under the name: the line runs down from the row's icon. */}
      <DisclosureBody open={open} id={logId} testId="live-command-log" className="ml-3.75 mr-2.5 mb-1.5 border-l border-app-border pl-2.75">
        {/* The phone's row is the name alone: the rest is read and pressed here. */}
        {phone && !ended && (
          <div data-testid="live-work-details" className="flex flex-wrap items-center gap-1.5 pb-1 text-mini">
            {wakesSign}
            {address}
            {lan}
            {row.wakes && <span className="text-app-text-secondary">{wakes}</span>}
            <span className="ml-auto flex items-center">{actions}</span>
          </div>
        )}
        <ProcessTail processId={row.id} variant="row" />
      </DisclosureBody>
    </div>
  );
}

/** The rows with a command that ended back in its place: the server lists the commands by their start. */
function withEnded(rows: readonly LiveWorkRow[], gone: LiveCommandRow): readonly LiveWorkRow[] {
  const at = rows.findIndex((r) => r.kind === 'command' && r.startedAt.localeCompare(gone.startedAt) > 0);
  return at < 0 ? [...rows, gone] : [...rows.slice(0, at), gone, ...rows.slice(at)];
}

export const SubAgentsStrip = memo(function SubAgentsStrip({ topicId, sessionKey, agents: atWork, max = Infinity }: { topicId: string; sessionKey?: string; /** How many agents the title counts; none, no title. */ agents: number; /** The most rows shown before «n more». */ max?: number }) {
  const tr = useT();
  const [all, setAll] = useState(false);
  const dismissed = useDismissedSubAgents();
  // An ended child whose result card is already in the chat is told there, once, with how it really ended.
  const told = useSubagentResultIds(sessionKey);
  const live = visibleRows(useLiveWork(topicId), dismissed).filter((r) => !(r.kind === 'agent' && r.state === 'ended' && told.has(r.id)));
  const disclose = useDisclosureToggle();
  const phone = useLayoutMobile();
  // The command whose log is open: ended with its log open, it keeps its row until the log closes.
  const [open, setOpen] = useState<LiveCommandRow | null>(null);
  const ended = !!open && !live.some((r) => r.id === open.id);
  const rows = open && ended ? withEnded(live, open) : live;
  if (rows.length === 0) return null;
  // One row over the limit is shown: «one more» would take its place.
  const shown = all || rows.length <= max + 1 ? rows : rows.slice(0, max);
  // Two on a line where a finger needs tall rows and the strip is wide; one left over has the line to itself.
  const agents = shown.filter((row) => row.kind === 'agent').length;
  const inPairs = agents - (agents % 2);

  const toggle = (row: LiveCommandRow, anchor: HTMLElement) => {
    const wasOpen = open?.id === row.id;
    // The log opens and closes under the row: the transcript keeps a reader at the bottom there,
    // anyone else's row where it was (CHAT-FOLD-01). An ended row leaves with its log: nothing to hold.
    if (!(wasOpen && ended)) disclose(anchor, { atEnd: true });
    setOpen(wasOpen ? null : row);
  };

  // The section is drawn with its rows, and hidden by nobody: a `:has(:empty)` that hid it while it was empty stayed on
  // in WebKit when the rows came, and the panel opened on nothing.
  return (
    <section>
    {atWork > 0 && <h3 className="flex items-center gap-1.5 px-2.5 pb-1 text-mini text-app-text-secondary"><Bot size={12} aria-hidden="true" />{tr('chat.work.agentsTitle')} <span className="text-app-text">{atWork}</span></h3>}
    <div className="work-flat">
    <div data-testid="subagents-strip" className={`${CHAT_STRIP_NEUTRAL} @container overflow-hidden`}>
      <div className="pointer-coarse:@lg:grid pointer-coarse:@lg:grid-cols-2">
      {shown.map((row, at) => (row.kind === 'agent'
        ? <SubAgentRow key={row.id} row={row} stacked phone={phone} paired={at < inPairs} />
        : (
          <CommandRow
            key={row.id}
            row={row}
            phone={phone}
            open={open?.id === row.id}
            ended={ended && open?.id === row.id}
            onToggle={(anchor) => toggle(row, anchor)}
            onStop={() => { if (open?.id === row.id) setOpen(null); }}
          />
        )))}
      </div>
      {shown.length < rows.length && (
        <button type="button" data-testid="subagents-more" onClick={() => setAll(true)} className="w-full py-1 pl-7.5 pr-2.5 text-left text-mini text-app-text-secondary hover:text-app-text coarse:min-h-11">
          {tr('chat.work.moreAgents', { n: String(rows.length - shown.length) })}
        </button>
      )}
    </div>
    </div>
    </section>
  );
});
