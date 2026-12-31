/** The mail rules in the order they run, a new one added on the spot, and what they did. */
import { useState } from 'react';
import { ArrowDown, ArrowUp, Mail, Plus, Trash2 } from 'lucide-react';
import { useT } from '../../../hooks/useT';
import { mailRulesApi } from '../../../lib/apiSystem';
import { conditionParts, movedPosition, rulesByMailbox, type MailRuleAction, type MailRuleView } from '../../../lib/mailRules';
import { Button } from '../../../ui/primitives/Button';
import { Switch } from '../../Shared/Switch';
import { NotRead } from '../../Shared/NotRead';
import { NewRule } from '../../Settings/MailRulesSection';
import type { useMailRules } from '../../Settings/useMailRules';
import { EntryRow, TOUCH } from '../EntryRow';
import { Mark } from './Mark';

export function MailRulesDetail({ mail }: { mail: ReturnType<typeof useMailRules> }) {
  const tr = useT();
  const [adding, setAdding] = useState(false);
  const { rules, boxes, history, error, failed, reload, act } = mail;
  if (!rules) return <NotRead source={{ state: failed ? 'failed' : 'reading', reread: reload }} title={failed ? tr('mailRules.loadFailed') : undefined} testId="settings-mail-retry" />;
  const groups = rulesByMailbox(rules);
  return (
    <div data-testid="mail-rules" className="flex flex-col gap-4">
      <div className="flex items-start gap-3">
        <Mark icon={Mail} />
        <div className="min-w-0 flex-1">
          <h3 className="text-title font-semibold text-app-text">{tr('scon.mail')}</h3>
          <p className="text-compact text-app-text-secondary">{tr('mailRules.intro')}</p>
        </div>
      </div>
      {error && <p role="alert" data-testid="mail-rules-error" className="text-compact text-red-700 dark:text-red-400">{error}</p>}
      {boxes.length === 0 && <p className="text-compact text-app-text-secondary">{tr('mailRules.noMailbox')}</p>}
      {groups.length === 0 && <p data-testid="mail-rules-empty" className="text-compact text-app-text-secondary">{tr('mailRules.empty')}</p>}
      {groups.map((group) => (
        <section key={group.mailbox} aria-label={group.mailbox} data-testid="mail-rules-mailbox">
          <h4 className="mb-1 break-all text-compact font-medium text-app-text-secondary">{group.mailbox}</h4>
          <ol className="divide-y divide-app-border rounded-lg border border-app-border">
            {group.rules.map((rule) => (
              <Rule key={rule.id} rule={rule} siblings={group.rules.length}
                onMove={(dir) => { const to = movedPosition(rule, group.rules.length, dir); if (to) void act(() => mailRulesApi.move(rule.id, to)); }}
                onToggle={() => void act(() => mailRulesApi.setEnabled(rule.id, !rule.enabled))}
                onRemove={() => void act(() => mailRulesApi.remove(rule.id))} />
            ))}
          </ol>
        </section>
      ))}
      {boxes.length > 0 && (
        <div className="flex flex-col gap-2">
          <div><Button variant="outline" icon={Plus} className={TOUCH} expanded={adding} testId="settings-mail-add" onClick={() => setAdding((v) => !v)}>{tr('scon.mail.add')}</Button></div>
          {adding && <NewRule boxes={boxes} onSave={(rule) => act(() => mailRulesApi.create(rule))} />}
        </div>
      )}
      <section>
        <h4 className="mb-1 text-compact font-semibold text-app-text">{tr('mailRules.history')}</h4>
        {history.length === 0 ? <p className="text-compact text-app-text-secondary">{tr('mailRules.historyEmpty')}</p> : (
          <ul data-testid="mail-rules-history" className="divide-y divide-app-border">
            {history.map((row) => (
              <li key={row.id} data-testid="mail-rules-history-row" data-status={row.status} className="py-1.5">
                <p className="break-words text-compact text-app-text">{row.ruleName} · {tr(`mailRules.action.${row.kind}`)}</p>
                <p className="break-all text-mini text-app-text-secondary">{row.mailbox} · {row.sender} · {tr(`mailRules.status.${row.status}`)} · {row.createdAt}</p>
                {row.detail && <p className="break-words text-mini text-app-text-secondary">{row.detail}</p>}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function Rule({ rule, siblings, onMove, onToggle, onRemove }: {
  rule: MailRuleView; siblings: number; onMove: (dir: -1 | 1) => void; onToggle: () => void; onRemove: () => void;
}) {
  const tr = useT();
  const parts = conditionParts(rule.condition);
  return (
    <li data-testid="mail-rule" data-rule-id={rule.id} data-enabled={rule.enabled}>
      <EntryRow
        title={<span className="min-w-0 break-all">{rule.position}. {rule.name}</span>}
        sub={(
          <>
            {parts.length === 0 ? tr('mailRules.always') : parts.map((p) => tr(`mailRules.${p.field}`, { value: p.value })).join(' · ')}
            {' → '}{rule.actions.map((a: MailRuleAction) => tr(`mailRules.action.${a.kind}`)).join(', ')}
            {rule.stop ? ` · ${tr('mailRules.stop')}` : ''}
          </>
        )}
      >
        <Button variant="ghost" icon={ArrowUp} className={TOUCH} label={`${tr('mailRules.up')} ${rule.name}`} onClick={rule.position > 1 ? () => onMove(-1) : false}>{tr('mailRules.up')}</Button>
        <Button variant="ghost" icon={ArrowDown} className={TOUCH} label={`${tr('mailRules.down')} ${rule.name}`} onClick={rule.position < siblings ? () => onMove(1) : false}>{tr('mailRules.down')}</Button>
        <Button variant="danger" icon={Trash2} className={TOUCH} label={`${tr('mailRules.remove')} ${rule.name}`} onClick={onRemove}>{tr('mailRules.remove')}</Button>
        <Switch testId="settings-mail-switch" checked={rule.enabled} label={tr('scon.mail.on', { name: rule.name })} onChange={onToggle} />
      </EntryRow>
    </li>
  );
}
