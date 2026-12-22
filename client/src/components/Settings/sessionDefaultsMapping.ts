/**
 * The global default session profile as the app settings store it: the
 * delegation model is the long-standing `taskSubagentModel`, the rest are the
 * `sessionDefault*` fields. A patch carries only the fields it names.
 */
import type { AppBehaviorSettings } from '../../lib/api';
import type { SessionDefaults } from '../../../../shared/session-defaults';

export function fromApp(s: AppBehaviorSettings | null): SessionDefaults {
  return {
    provider: s?.sessionDefaultProvider ?? null,
    model: s?.sessionDefaultModel ?? null,
    effort: s?.sessionDefaultEffort ?? null,
    fast: s?.sessionDefaultFast ?? null,
    subagentModel: s?.taskSubagentModel ?? null,
  };
}

export function toApp(patch: Partial<SessionDefaults>): Partial<AppBehaviorSettings> {
  const out: Partial<AppBehaviorSettings> = {};
  if ('provider' in patch) out.sessionDefaultProvider = patch.provider ?? null;
  if ('model' in patch) out.sessionDefaultModel = patch.model ?? null;
  if ('effort' in patch) out.sessionDefaultEffort = patch.effort ?? null;
  if ('fast' in patch) out.sessionDefaultFast = patch.fast ?? null;
  if ('subagentModel' in patch) out.taskSubagentModel = patch.subagentModel ?? null;
  return out;
}
