/** What a mail rule's row says and does, one source for the panel and the Settings page. */
import type { useT } from '../../hooks/useT';
import { mailRulesApi } from '../../lib/apiSystem';
import { conditionParts, movedPosition, type MailRuleView } from '../../lib/mailRules';
import type { useMailRules } from './useMailRules';

export interface MailRuleRow {
  rule: MailRuleView;
  siblings: number;
  onMove: (dir: -1 | 1) => void;
  onToggle: () => void;
  onRemove: () => void;
}

export function mailRuleRow(rule: MailRuleView, siblings: number, act: ReturnType<typeof useMailRules>['act']): MailRuleRow {
  return {
    rule,
    siblings,
    onMove: (dir) => {
      const to = movedPosition(rule, siblings, dir);
      if (to) void act(() => mailRulesApi.move(rule.id, to));
    },
    onToggle: () => void act(() => mailRulesApi.setEnabled(rule.id, !rule.enabled)),
    onRemove: () => void act(() => mailRulesApi.remove(rule.id)),
  };
}

/** The rule in one line: when it applies, what it does, whether it stops the ones after it. */
export function mailRuleWords(rule: MailRuleView, tr: ReturnType<typeof useT>): string {
  const parts = conditionParts(rule.condition);
  const when = parts.length === 0 ? tr('mailRules.always') : parts.map((p) => tr(`mailRules.${p.field}`, { value: p.value })).join(' · ');
  const does = rule.actions.map((a) => tr(`mailRules.action.${a.kind}`)).join(', ');
  return `${when} → ${does}${rule.stop ? ` · ${tr('mailRules.stop')}` : ''}`;
}
