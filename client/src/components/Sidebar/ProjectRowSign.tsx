import { useT } from '../../hooks/useT';
import { openChatWithQuestions } from '../../state/chatQuestions';
import { RowSign } from './RowEnd';
import { allGoing, wantingState, wantingWords } from './rowTotals';
import { useAsked } from './useChatCounts';
import type { RowState } from '../../lib/rowState';
import type { ProjectRowSignals } from './useProjectRowState';

/** How many rows of a project have something for the person, in the most urgent colour, one step after its name, and how many of them work. */
export function ProjectRowSign({ signals, state, name, atWork }: { signals: ProjectRowSignals; state: RowState; name: string; atWork: number }) {
  const tr = useT();
  const { here, wanting, folded } = signals;
  const { first } = useAsked(here);
  const most = wantingState(wanting);
  const words = wantingWords(tr, wanting);
  return (
    <RowSign
      state={state}
      name={name}
      count={wanting.length}
      going={signals.tier !== 'needs-you' && allGoing(wanting)}
      atWork={atWork}
      open={!folded}
      inside={{ n: wanting.length, state: most, words }}
      label={state === 'working' ? (atWork > 1 ? tr('folders.working', { n: atWork }) : tr('rowState.working')) : words || undefined}
      onPress={most === 'needs-you' && first ? () => openChatWithQuestions(first) : undefined}
    />
  );
}
