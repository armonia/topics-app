import { ShieldCheck } from 'lucide-react';
import { Button } from '../../ui/primitives/Button';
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
    <Button
      variant="ghost"
      size="sm"
      icon={ShieldCheck}
      testId="composer-permission-policy"
      onClick={onReset}
      title={tr('permissionPolicy.composerReset')}
    >
      {mode}
    </Button>
  );
}
