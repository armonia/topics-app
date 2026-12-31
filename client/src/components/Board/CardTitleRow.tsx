/**
 * A card at «Titles»: the square that says how it stands (the same one the
 * overviews draw) and the title, which gets the whole width. Under it, small and
 * only when there is something to say: the project where nothing around the card
 * names it, the channel it came from, the agent that follows it, a question
 * open. Priority is a flag, full when urgent: an arrow in this board only ever
 * folds. Everything else is one stop closer.
 */
import '../../lib/i18n-card-words';
import type { ReactNode } from 'react';
import { Flag } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { ProjectFavicon } from '../Shared/ProjectFavicon';
import { CHANNEL_MARKS } from '../../lib/brandIcons';
import type { BoardTask } from '../../lib/board';
import { priorityLabel } from './constants';
import { OwnerGlyph } from './OriginChipView';
import type { ChannelChip } from './channelChip';
import type { OwnerChip } from './ownerChip';
import { cardTone } from './overviewModel';
import { ToneSquare } from './ToneSquare';

const CHANNEL_NAME: Record<ChannelChip['kind'], string> = { discord: 'Discord', whatsapp: 'WhatsApp', telegram: 'Telegram' };

export function CardTitleRow({ task, project, projectPath, owner, channel, questions }: {
  task: BoardTask;
  /** The project's name, where nothing around the card says it. */
  project: string | null;
  projectPath?: string;
  /** The always-on agent that follows it. */
  owner: OwnerChip | null;
  channel: ChannelChip | null;
  questions: ReactNode;
}) {
  const tr = useT();
  const Mark = channel ? CHANNEL_MARKS[CHANNEL_NAME[channel.kind]] : undefined;
  const priority = tr('board.card.priorityTitle', { label: priorityLabel(tr, task.priority) ?? task.priority });
  return (
    <span data-testid="card-title-row" className="flex min-w-0 gap-2 coarse:py-1.5">
      <ToneSquare tone={cardTone(task)} className="mt-1.25 h-2.5 w-2.5" />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1">
          <span data-testid="card-title-text" data-zoom-title className="min-w-0 flex-1 truncate text-prose leading-5">{task.text}</span>
          {task.priority >= 3 && <span role="img" aria-label={priority} title={priority} className={`shrink-0 ${task.priority >= 4 ? 'text-app-text' : 'text-app-text-secondary'}`}><Flag className={`h-3 w-3 ${task.priority >= 4 ? 'fill-current' : ''}`} aria-hidden /></span>}
        </span>
        {(project !== null || !!Mark || owner || questions) && (
          <span data-testid="card-title-facts" className="flex h-4 min-w-0 items-center gap-1.5 text-mini text-app-text-secondary">
            {project !== null && <>
              {projectPath && <ProjectFavicon path={projectPath} size={12} className="shrink-0" />}
              <span className="min-w-0 truncate" title={project}>{project}</span>
            </>}
            {channel && Mark && <span className="flex shrink-0" title={channel.title}><Mark className="h-3 w-3" aria-hidden /></span>}
            {owner && <span className="flex shrink-0" title={owner.title}><OwnerGlyph ownerKey={owner.key} /></span>}
            {questions}
          </span>
        )}
      </span>
    </span>
  );
}
