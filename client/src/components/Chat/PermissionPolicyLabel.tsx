import { ShieldCheck } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { policyLabelKey, topicOverridesPolicy } from '../../lib/permissionPolicy';
import type { PermissionPolicy } from '../../../../shared/types';

/**
 * A small label in the composer, shown ONLY when this chat has its own
 * permission policy instead of following the project's. Clicking it hands the
 * chat back to the default. The full choice lives in the chat settings and in
 * Settings, not in the row where it was always in the way.
 */
export function PermissionPolicyLabel({ policy, onReset }: {
  policy: PermissionPolicy | null | undefined;
  onReset: () => void;
}) {
  const tr = useT();
  if (!topicOverridesPolicy(policy)) return null;
  const mode = tr(policyLabelKey(policy));
  return (
    <button
      type="button"
      data-testid="composer-permission-policy"
      data-policy={policy}
      onClick={onReset}
      title={tr('permissionPolicy.composerReset')}
      aria-label={tr('permissionPolicy.composerLabel', { mode })}
      className="h-7 coarse:h-11 px-2 inline-flex items-center gap-1 rounded-lg text-mini font-medium text-amber-600 dark:text-amber-400 bg-amber-500/10 hover:bg-amber-500/20 transition-colors"
    >
      <ShieldCheck size={13} className="flex-shrink-0" />
      <span>{mode}</span>
    </button>
  );
}
