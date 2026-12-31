/** The mail rules of each mailbox, what they did, and a write that reads again. */
import { useCallback, useEffect, useState } from 'react';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import MAIL_RULES_IT from '../../lib/i18n-mail-rules-it';
import MAIL_RULES_EN from '../../lib/i18n-mail-rules-en';
import { mailRulesApi } from '../../lib/apiSystem';
import { refusalMessage, type MailRuleView, type MailRuleActionRow, type MailRuleMailbox } from '../../lib/mailRules';

addCatalogue('it', MAIL_RULES_IT);
addCatalogue('en', MAIL_RULES_EN);

export function useMailRules() {
  const tr = useT();
  const [rules, setRules] = useState<MailRuleView[] | null>(null);
  const [boxes, setBoxes] = useState<MailRuleMailbox[]>([]);
  const [history, setHistory] = useState<MailRuleActionRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const reload = useCallback(() => Promise.all([mailRulesApi.list(), mailRulesApi.actions()]).then(([list, actions]) => {
    setRules(list.rules); setBoxes(list.mailboxes); setHistory(actions.actions); setError(null); setFailed(false);
  }).catch(() => { setError(tr('mailRules.loadFailed')); setFailed(true); }), [tr]);
  useEffect(() => { void reload(); }, [reload]);

  const act = async (run: () => Promise<unknown>) => {
    try { await run(); } catch (err) { setError(refusalMessage(err, tr('mailRules.saveFailed'))); return; }
    await reload();
  };

  return { rules, boxes, history, error, failed, reload, act };
}
