import { useContext, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { Button } from '../../ui/primitives/Button';
import type { ToolCall } from '../../types';
import type { sendOutcomeOf } from '../../../../shared/outbound-confirm';
import { RowSendContext } from './rowSendContext';

/** The one line under a send confirmation that sent nothing, with the way to get an expired one back. */
export function SendOutcomeLine({ toolCall, outcome }: { toolCall: ToolCall; outcome: NonNullable<ReturnType<typeof sendOutcomeOf>> }) {
  const tr = useT();
  const send = useContext(RowSendContext);
  const [asked, setAsked] = useState(false);
  const askAgain = () => {
    const args = (toolCall.args ?? {}) as Record<string, unknown>;
    const call = [args.service, args.resource, args.subresource, args.method].filter((p) => typeof p === 'string' && p).join(' ');
    setAsked(true);
    void send?.current?.(tr('chat.confirm.askAgainMessage', { call: call || 'google_call' }));
  };
  return (
    <div className="ml-5 mb-1 flex flex-wrap items-center gap-2 text-compact text-app-text" data-testid={`send-outcome-${toolCall.id}`}>
      <span>{tr(outcome === 'expired' ? 'chat.confirm.expired' : 'chat.confirm.notSent')}</span>
      {outcome === 'expired' && send && (
        <Button
          variant="outline"
          icon={RotateCcw}
          onClick={asked ? false : askAgain}
          testId={`send-ask-again-${toolCall.id}`}
          className="coarse:min-h-11"
        >
          {tr(asked ? 'chat.confirm.asked' : 'chat.confirm.askAgain')}
        </Button>
      )}
    </div>
  );
}
