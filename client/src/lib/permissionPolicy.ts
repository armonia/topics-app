import type { PermissionPolicy } from '../../../shared/types';

/** The four ways a chat can ask for permission, in order from most to least control. */
export const PERMISSION_POLICY_CHOICES: PermissionPolicy[] = ['review', 'ask', 'auto-apply', 'yolo'];

/** i18n key of a policy's name and one-line explanation. */
export function policyLabelKey(p: PermissionPolicy): string { return `permissionPolicy.${p}.label`; }
export function policyBlurbKey(p: PermissionPolicy): string { return `permissionPolicy.${p}.blurb`; }

/** The composer shows a label only when the topic has its own policy (null = follows the default). */
export function topicOverridesPolicy(policy: PermissionPolicy | null | undefined): policy is PermissionPolicy {
  return policy === 'review' || policy === 'ask' || policy === 'auto-apply' || policy === 'yolo';
}
