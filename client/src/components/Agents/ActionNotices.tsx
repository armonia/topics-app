/**
 * Why the last command did not go through: a job of Topics the server refused,
 * one of the hub's, or «Get it fixed». On every page that has the buttons, so a
 * press never ends in silence.
 */
import { X } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { DANGER_TEXT } from '../../lib/popoverStyles';
import { IconButton } from '../../ui/primitives/Button';
import type { AgentsPageData } from './useAgentsPage';

/** `jobError` off: an open row or the form is already saying it. */
export function ActionNotices({ page, jobError = true }: { page: AgentsPageData; jobError?: boolean }) {
  const tr = useT();
  const { hub, jobs } = page;
  const notices = [
    hub.refusal && { id: 'automations-refusal', text: tr(`auto.refusal.${hub.refusal.why}`, { what: tr(`auto.what.${hub.refusal.what}`) }), clear: hub.clearRefusal },
    hub.fixRefusal !== null && { id: 'automations-fix-refusal', text: tr('auto.fix.failed', { why: hub.fixRefusal }), clear: hub.clearFixRefusal },
    jobError && jobs.error && { id: 'sj-error', text: jobs.error, clear: jobs.clearError },
  ].filter((notice) => !!notice);
  return notices.map((notice) => (
    <div key={notice.id} role="alert" data-testid={notice.id} className={`mt-2.5 flex items-center gap-2 rounded border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-compact ${DANGER_TEXT}`}>
      <span className="min-w-0 flex-1 break-words">{notice.text}</span>
      <IconButton icon={X} label={tr('auto.close')} className="coarse:h-11 coarse:w-11" onClick={notice.clear} />
    </div>
  ));
}
