/**
 * HARNESS OF ONE CHAT: the same six layers as the agents' view, with the
 * weights of that chat. They come only from `/api/context/analyze`, the answer
 * the chat's inspector draws, so the two screens cannot disagree.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { CONTEXT_LAYERS, type ContextLayer } from '../../../../shared/context-layers';
import { useContextInspector } from '../../hooks/useContextInspector';
import { useT } from '../../hooks/useT';
import { useTokenText } from '../../hooks/useTokenText';
import { topicsApi } from '../../lib/api';
import { DANGER_TEXT } from '../../lib/popoverStyles';
import { BTN } from '../Agents/AgentConfigPieces';
import { HarnessLayer } from './HarnessLayer';
import { openSystemPlace, type SystemSection } from './systemNav';

export function ChatHarness({ chatId, onAgents }: { chatId: string; onAgents: () => void }) {
  const tr = useT();
  const tokens = useTokenText();
  const { layers, error, reload } = useContextInspector(chatId);
  const [name, setName] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void topicsApi.get(chatId).then((t) => { if (alive) setName(t.name); }).catch(() => { /* the layers below say it: same missing chat */ });
    return () => { alive = false; };
  }, [chatId]);

  // The pane stays mounted behind the chat: opening it again from the
  // inspector must read what was switched off or rewritten in between.
  useEffect(() => {
    window.addEventListener('topics:open-utility', reload);
    return () => window.removeEventListener('topics:open-utility', reload);
  }, [reload]);

  const link = (label: string, section: SystemSection) => (
    <button type="button" onClick={() => openSystemPlace(section)} className="underline hover:text-primary">{label}</button>
  );
  const where: Record<ContextLayer, ReactNode> = {
    base: tr('system.harness.where.base'),
    rules: tr('system.harness.where.rules'),
    agent: tr('system.harness.chat.whereAgent'),
    tools: link(tr('system.harness.where.tools'), 'tools'),
    memory: link(tr('system.harness.where.memory'), 'memory'),
    turn: tr('system.harness.where.turn'),
  };

  return (
    <section data-testid="chat-harness" className="max-w-3xl space-y-4">
      <button type="button" data-testid="chat-harness-back" onClick={onAgents} className={`${BTN} inline-flex items-center gap-1.5`}>
        <ArrowLeft size={13} aria-hidden="true" />
        {tr('system.harness.chat.back')}
      </button>
      <h2 data-testid="chat-harness-title" className="break-words text-body font-semibold text-app-text">{tr('system.harness.chat.title', { name: name ?? '…' })}</h2>
      <p className="text-prose text-app-text-secondary">{tr('system.harness.chat.intro')}</p>
      {error && !layers && <p role="alert" className={`text-prose ${DANGER_TEXT}`}>{tr('system.harness.chat.failed')}</p>}
      {!error && !layers && <p className="text-prose text-app-text-secondary">{tr('system.reading')}</p>}
      {layers && (
        <ol className="space-y-2">
          {CONTEXT_LAYERS.map((id) => (
            <HarnessLayer
              key={id} id={id} title={tr(`system.harness.${id}`)} hint={tr(`system.harness.chat.hint.${id}`)}
              weight={id === 'turn' && layers.turn === 0 ? tr('system.harness.grows') : tokens(layers[id])}
              tokens={layers[id]} where={where[id]}
            />
          ))}
        </ol>
      )}
    </section>
  );
}
