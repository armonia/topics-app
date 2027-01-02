import { useEffect, useState } from 'react';
import { useT } from '../../hooks/useT';
import { chatApi } from '../../lib/apiChat';
import type { ApprovableCardView } from '../../../../shared/types';

/**
 * The cards an `ask_user_question` option approves, under the option, BEFORE the click (card
 * be52a064).
 *
 * An option may carry `approve_task_ids`: picking it writes the person's ok on those cards and
 * starts their land. The label alone ("Yes, go ahead") does not say which cards those are, so an
 * agent could tie cards to a yes the person never saw named. Each card is listed here with its
 * title and a link to it, and with the verdict the server will apply on the click: a card that
 * is not in review, or that sits on another board, is shown as one the click will NOT approve.
 */
export function AskApprovedCards({ sessionKey, taskIds }: { sessionKey: string; taskIds: string[] }) {
  const tr = useT();
  const key = `${sessionKey}\n${taskIds.join(',')}`;
  // The answer is kept with the request it answers: a stale one (other ids, other chat) reads as loading.
  const [read, setRead] = useState<{ key: string; cards: ApprovableCardView[] } | null>(null);
  const cards = read?.key === key ? read.cards : null;
  useEffect(() => {
    const ac = new AbortController();
    const [chat, idList] = key.split('\n');
    const ids = idList!.split(',');
    chatApi.approvableCards(chat!, ids, ac.signal)
      .then((r) => { if (!ac.signal.aborted) setRead({ key, cards: r.cards }); })
      // A failed read still names the ids: the person sees what the option points at.
      .catch(() => { if (!ac.signal.aborted) setRead({ key, cards: ids.map((taskId) => ({ taskId, verdict: 'not_found' as const })) }); });
    return () => ac.abort();
  }, [key]);

  const why = (c: ApprovableCardView): string | null => {
    if (c.verdict === 'not_found') return tr('ask.approves.notFound');
    if (c.verdict === 'not_in_review') return tr('ask.approves.notInReview');
    if (c.verdict === 'other_project') return tr('ask.approves.otherProject');
    return null;
  };

  return (
    <div className="mt-1 text-compact leading-snug" data-testid="ask-approves">
      <div className="text-mini uppercase tracking-wide text-app-text-muted">{tr('ask.approves.heading')}</div>
      {cards === null ? (
        <div className="text-app-text-muted" data-testid="ask-approves-loading">{tr('ask.approves.loading')}</div>
      ) : (
        <ul className="space-y-0.5">
          {cards.map((c) => {
            const refused = why(c);
            return (
              <li
                key={c.taskId}
                data-testid="ask-approves-card"
                data-task-id={c.taskId}
                data-verdict={c.verdict}
                className="min-w-0 break-words"
              >
                {/* The link opens the card in the board drawer (BootDeepLinkResolver: /task/<id>). */}
                <a
                  href={`/task/${encodeURIComponent(c.taskId)}`}
                  target="_blank"
                  rel="noreferrer"
                  className={refused ? 'text-app-text-muted line-through' : 'text-primary hover:underline'}
                >
                  {c.title || c.taskId.slice(0, 8)}
                </a>
                {refused && <span className="ml-1.5 text-mini text-amber-700 dark:text-amber-400">{refused}</span>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** The command picking the option lets run once (AGENT-PERMIT-01), whole and as written: a shortened one is another command. */
export function AskApprovedCommand({ command, cwd }: { command: string; cwd?: string }) {
  const tr = useT();
  return (
    <div className="pl-7 pr-1.5 pb-1 text-compact leading-snug" data-testid="ask-command">
      <div className="text-mini uppercase tracking-wide text-app-text-muted">{tr('ask.approves.heading')}</div>
      {[cwd, command].map((text, i) => text && <code key={i} className="block whitespace-pre-wrap break-all">{text}</code>)}
    </div>
  );
}
