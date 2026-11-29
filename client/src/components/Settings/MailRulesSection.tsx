/**
 * MAIL RULES (rule P9): the rules of each mailbox in the order they run, a form for a new one, and the history of
 * what they did. The actions on offer are alert, card, draft. There is no send, here or in the server's type.
 */
import { useCallback, useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import MAIL_RULES_IT from '../../lib/i18n-mail-rules-it';
import MAIL_RULES_EN from '../../lib/i18n-mail-rules-en';
import { mailRulesApi } from '../../lib/apiSystem';
import { useBoardProjects } from '../../lib/boardProjectsStore';
import {
  conditionParts, movedPosition, refusalMessage, rulesByMailbox,
  type MailRuleView, type MailRuleAction, type MailRuleActionRow, type MailRuleMailbox,
} from '../../lib/mailRules';
import { Select } from '../Shared/Select';
import { Button } from '../../ui/primitives/Button';
import { DANGER_TEXT } from '../../lib/popoverStyles';

addCatalogue('it', MAIL_RULES_IT);
addCatalogue('en', MAIL_RULES_EN);

const FIELD = 'w-full rounded-md border border-app-border bg-app-bg px-2 py-1 text-compact text-app-text';

export function MailRulesSection() {
  const tr = useT();
  const [rules, setRules] = useState<MailRuleView[] | null>(null);
  const [boxes, setBoxes] = useState<MailRuleMailbox[]>([]);
  const [history, setHistory] = useState<MailRuleActionRow[]>([]);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(() => Promise.all([mailRulesApi.list(), mailRulesApi.actions()]).then(([list, actions]) => {
    setRules(list.rules); setBoxes(list.mailboxes); setHistory(actions.actions); setError(null);
  }).catch(() => setError(tr('mailRules.loadFailed'))), [tr]);
  useEffect(() => { void reload(); }, [reload]);

  const act = async (run: () => Promise<unknown>) => {
    try { await run(); } catch (err) { setError(refusalMessage(err, tr('mailRules.saveFailed'))); return; }
    await reload();
  };

  const groups = rulesByMailbox(rules ?? []);
  return (
    <div className="flex flex-col gap-3 p-3 text-compact" data-testid="mail-rules">
      <p className="text-app-text-secondary">{tr('mailRules.intro')}</p>
      {error && <p role="alert" className={DANGER_TEXT} data-testid="mail-rules-error">{error}</p>}
      {boxes.length === 0 && rules !== null && <p className="text-app-text-muted">{tr('mailRules.noMailbox')}</p>}
      <h3 className="font-medium text-app-text">{tr('mailRules.rules')}</h3>
      {rules !== null && groups.length === 0 && <p className="text-app-text-muted" data-testid="mail-rules-empty">{tr('mailRules.empty')}</p>}
      {groups.map((group) => (
        <section key={group.mailbox} aria-label={group.mailbox} data-testid="mail-rules-mailbox">
          <h4 className="mb-1 break-all text-mini text-app-text-muted">{group.mailbox}</h4>
          <ol className="flex flex-col gap-1">
            {group.rules.map((rule) => (
              <RuleRow key={rule.id} rule={rule} siblings={group.rules.length}
                onMove={(dir) => { const to = movedPosition(rule, group.rules.length, dir); if (to) void act(() => mailRulesApi.move(rule.id, to)); }}
                onToggle={() => void act(() => mailRulesApi.setEnabled(rule.id, !rule.enabled))}
                onRemove={() => void act(() => mailRulesApi.remove(rule.id))} />
            ))}
          </ol>
        </section>
      ))}
      {boxes.length > 0 && <NewRule boxes={boxes} onSave={(rule) => act(() => mailRulesApi.create(rule))} />}
      <h3 className="font-medium text-app-text">{tr('mailRules.history')}</h3>
      {history.length === 0 ? <p className="text-app-text-muted">{tr('mailRules.historyEmpty')}</p> : (
        <ul className="flex flex-col gap-1" data-testid="mail-rules-history">
          {history.map((row) => (
            <li key={row.id} className="rounded-md bg-app-hover px-2 py-1" data-testid="mail-rules-history-row" data-status={row.status}>
              <p className="break-words text-app-text">{row.ruleName} · {tr(`mailRules.action.${row.kind}`)}</p>
              <p className="break-all text-mini text-app-text-muted">{row.mailbox} · {row.sender} · {tr(`mailRules.status.${row.status}`)} · {row.createdAt}</p>
              {row.detail && <p className="break-words text-mini text-app-text-secondary">{row.detail}</p>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RuleRow({ rule, siblings, onMove, onToggle, onRemove }: {
  rule: MailRuleView; siblings: number; onMove: (dir: -1 | 1) => void; onToggle: () => void; onRemove: () => void;
}) {
  const tr = useT();
  const parts = conditionParts(rule.condition);
  return (
    <li className="rounded-md border border-app-border px-2 py-1.5" data-testid="mail-rule" data-rule-id={rule.id} data-enabled={rule.enabled}>
      <p className="break-words font-medium text-app-text">{rule.position}. {rule.name}{!rule.enabled && <span className="ml-1.5 text-mini text-app-text-muted">{tr('mailRules.disabled')}</span>}</p>
      <p className="break-words text-app-text-secondary">
        {parts.length === 0 ? tr('mailRules.always') : parts.map((p) => tr(`mailRules.${p.field}`, { value: p.value })).join(' · ')}
        {' → '}{rule.actions.map((a: MailRuleAction) => tr(`mailRules.action.${a.kind}`)).join(', ')}
        {rule.stop ? ` · ${tr('mailRules.stop')}` : ''}
      </p>
      <div className="mt-1 flex flex-wrap gap-1">
        <Button variant="ghost" size="sm" icon={ArrowUp} onClick={rule.position > 1 ? () => onMove(-1) : false} title={tr('mailRules.up')}>{tr('mailRules.up')}</Button>
        <Button variant="ghost" size="sm" icon={ArrowDown} onClick={rule.position < siblings ? () => onMove(1) : false} title={tr('mailRules.down')}>{tr('mailRules.down')}</Button>
        <Button variant="ghost" size="sm" onClick={onToggle}>{tr(rule.enabled ? 'mailRules.disable' : 'mailRules.enable')}</Button>
        <Button variant="ghost" size="sm" icon={Trash2} onClick={onRemove}>{tr('mailRules.remove')}</Button>
      </div>
    </li>
  );
}

function NewRule({ boxes, onSave }: {
  boxes: MailRuleMailbox[];
  onSave: (rule: { mailbox: string; name: string; condition: MailRuleView['condition']; actions: MailRuleAction[]; stop: boolean }) => Promise<void>;
}) {
  const tr = useT();
  const projects = useBoardProjects() ?? [];
  const [mailbox, setMailbox] = useState(boxes[0]?.name ?? '');
  const [name, setName] = useState('');
  const [from, setFrom] = useState('');
  const [subject, setSubject] = useState('');
  const [messageClass, setMessageClass] = useState('');
  const [alert, setAlert] = useState(true);
  const [card, setCard] = useState(false);
  const [draft, setDraft] = useState(false);
  const [projectId, setProjectId] = useState('');
  const [stop, setStop] = useState(false);
  const box = boxes.find((b) => b.name === mailbox);

  const submit = () => {
    const actions: MailRuleAction[] = [];
    if (alert) actions.push({ kind: 'alert' });
    if (card && (projectId || projects[0])) actions.push({ kind: 'card', projectId: projectId || projects[0]!.projectId });
    if (draft) actions.push({ kind: 'draft' });
    const condition: MailRuleView['condition'] = {};
    if (from.trim()) condition.from = from.trim();
    if (subject.trim()) condition.subjectContains = subject.trim();
    if (messageClass.trim()) condition.messageClass = messageClass.trim();
    void onSave({ mailbox, name: name.trim(), condition, actions, stop }).then(() => { setName(''); setFrom(''); setSubject(''); setMessageClass(''); });
  };

  const label = 'flex flex-col gap-0.5 text-mini text-app-text-muted';
  return (
    <form className="flex flex-col gap-2 rounded-md border border-app-border p-2" data-testid="mail-rule-form" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h3 className="font-medium text-app-text">{tr('mailRules.new')}</h3>
      <label className={label}>{tr('mailRules.field.mailbox')}
        <Select ariaLabel={tr('mailRules.field.mailbox')} value={mailbox} onChange={setMailbox} testId="mail-rule-mailbox"
          options={boxes.map((b) => ({ value: b.name, label: b.name }))} />
      </label>
      <label className={label}>{tr('mailRules.field.name')}
        <input className={FIELD} value={name} onChange={(e) => setName(e.target.value)} data-testid="mail-rule-name" />
      </label>
      <label className={label}>{tr('mailRules.field.from')}
        <input className={FIELD} value={from} onChange={(e) => setFrom(e.target.value)} data-testid="mail-rule-from" />
      </label>
      <label className={label}>{tr('mailRules.field.subject')}
        <input className={FIELD} value={subject} onChange={(e) => setSubject(e.target.value)} data-testid="mail-rule-subject" />
      </label>
      <label className={label}>{tr('mailRules.field.class')}
        <input className={FIELD} value={messageClass} onChange={(e) => setMessageClass(e.target.value)} data-testid="mail-rule-class" />
      </label>
      <fieldset className="flex flex-col gap-1 text-app-text">
        <label className="flex items-center gap-2"><input type="checkbox" checked={alert} onChange={(e) => setAlert(e.target.checked)} />{tr('mailRules.action.alert')}</label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={card} onChange={(e) => setCard(e.target.checked)} data-testid="mail-rule-card" />{tr('mailRules.action.card')}</label>
        {card && (
          <Select ariaLabel={tr('mailRules.field.project')} value={projectId || projects[0]?.projectId || ''} onChange={setProjectId}
            options={projects.map((p) => ({ value: p.projectId, label: p.name }))} />
        )}
        {box?.canDraft && <label className="flex items-center gap-2"><input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} />{tr('mailRules.action.draft')}</label>}
        <label className="flex items-center gap-2"><input type="checkbox" checked={stop} onChange={(e) => setStop(e.target.checked)} />{tr('mailRules.field.stop')}</label>
      </fieldset>
      <div><Button variant="primary" onClick={submit}>{tr('mailRules.save')}</Button></div>
    </form>
  );
}
