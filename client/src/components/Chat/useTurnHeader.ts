import { useMemo } from 'react';
import type { ChatMessage, Topic } from '../../types';
import { isMeteredProvider, onClaudePlan, providerLabel } from '../../../../shared/provider-labels';
import { friendlyModelLabel } from '../../lib/modelLabel';
import type { TurnHeaderInfo } from './turnHeaderContext';
import { turnErrorOf } from './turnError';

/**
 * What a turn's rows say about the turn they belong to.
 *
 * The same object until one of these facts changes, and never one per message:
 * it is a context that every tool row reads, and the message in flight is a new
 * object at each piece it receives, so depending on it woke them all each time,
 * past their own `memo`.
 */
export function useTurnHeader(topic: Pick<Topic, 'provider' | 'model'>, msg: ChatMessage): TurnHeaderInfo {
  const { provider, model: chatModel } = topic;
  const { model } = msg;
  const durationMs = msg.latencyMs ?? undefined;
  const failed = !!turnErrorOf(msg);
  return useMemo(() => ({
    agent: provider ? providerLabel(provider) : undefined,
    model: model ? friendlyModelLabel(model) : undefined,
    durationMs,
    metered: isMeteredProvider(provider),
    // A turn still streaming may not carry its model yet: the chat's own, or the share would flip in under the eyes.
    onPlan: onClaudePlan(provider, model ?? chatModel),
    failed,
  }), [provider, chatModel, model, durationMs, failed]);
}
