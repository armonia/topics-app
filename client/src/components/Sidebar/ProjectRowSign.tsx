import { useT } from '../../hooks/useT';
import { openChatWithQuestions } from '../../state/chatQuestions';
import { RowSign } from './RowEnd';
import { useAsked } from './useChatCounts';
import { useProjectRowState, type ProjectRowSignals } from './useProjectRowState';

/** The most urgent state inside a project, one step after its name, and how many of its rows work. */
export function ProjectRowSign({ signals, atWork, askingNames, ringingWords }: {
  signals: ProjectRowSignals;
  atWork: number;
  /** The names of the chats that ask, for the tooltip. */
  askingNames: string;
  ringingWords?: string;
}) {
  const tr = useT();
  const { here, ringing } = signals;
  const state = useProjectRowState(signals);
  const { n: asks, first } = useAsked(here);
  return (
    <RowSign
      state={state}
      count={state === 'needs-you' ? Math.max(asks, ringing) : ringing}
      atWork={atWork}
      open={!signals.folded}
      label={state === 'still' ? undefined : [state === 'working' && atWork > 1 ? tr('folders.working', { n: atWork }) : tr(`rowState.${state}`), state === 'needs-you' && askingNames, ringingWords].filter(Boolean).join(' · ')}
      onPress={state === 'needs-you' && first ? () => openChatWithQuestions(first) : undefined}
    />
  );
}
