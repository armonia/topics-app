import '../../lib/i18n-settings-words';
import { useState } from 'react';
import { Plus } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { connectionsApi, type ConnectionRow } from '../../lib/api';
import { needsSignature } from '../../lib/apiConnections';
import { Button } from '../../ui/primitives/Button';
import { TextArea } from '../../ui/primitives/Field';
import { readPastedList, type PasteEntry } from './connectionsPaste';

/** Why an entry of the last run was refused, by its position in the field. */
type Refusals = Record<number, 'connections.paste.notSaved' | 'connections.needsSignature'>;

/** Many accesses at once: paste the list, read what it holds, press once. */
export function PasteConnections({ existingNames, onAdded }: { existingNames: string[]; onAdded: (row: ConnectionRow) => void }) {
  const t = useT();
  const [source, setSource] = useState('');
  const [saving, setSaving] = useState(false);
  const [outcome, setOutcome] = useState<{ added: number; failed: number; refusals: Refusals } | null>(null);

  const entries = source.trim() ? readPastedList(source, existingNames) : [];
  const good = (entries ?? []).filter((e) => e.body);
  const count = (key: string, n: number) => t(n === 1 ? `${key}.one` : key, { n });

  const submit = async () => {
    if (!entries || good.length === 0 || saving) return;
    setSaving(true);
    setOutcome(null);
    const left: { entry: PasteEntry; refusal?: Refusals[number] }[] = [];
    let added = 0;
    let unsigned = false;
    for (const entry of entries) {
      if (!entry.body) { left.push({ entry }); continue; }
      // A missing signature ends the run: going on would ask the person again for every row.
      if (unsigned) { left.push({ entry, refusal: 'connections.needsSignature' }); continue; }
      try {
        onAdded(await connectionsApi.add(entry.body));
        added += 1;
      } catch (err) {
        unsigned = needsSignature(err);
        left.push({ entry, refusal: unsigned ? 'connections.needsSignature' : 'connections.paste.notSaved' });
      }
    }
    const refusals: Refusals = {};
    left.forEach((l, i) => { if (l.refusal) refusals[i + 1] = l.refusal; });
    setSource(left.length ? JSON.stringify(left.map((l) => l.entry.raw), null, 2) : '');
    setOutcome({ added, failed: left.length, refusals });
    setSaving(false);
  };

  return (
    <div className="flex flex-col gap-2">
      <TextArea label={t('connections.paste.label')} hint={t('connections.paste.hint')} value={source}
        onChange={(v) => { setSource(v); setOutcome(null); }} rows={6} mono verbatim disabled={saving} testId="connection-paste-text" />
      {entries === null && <p className="text-mini text-red-500" role="alert">{t('connections.paste.unreadable')}</p>}
      {outcome && (
        <p className="text-mini font-medium" role="status" data-testid="connection-paste-outcome">
          {t('connections.paste.outcome', { added: outcome.added, failed: outcome.failed })}
        </p>
      )}
      {!saving && entries && entries.length > 0 && (
        <>
          <p className="text-mini text-app-text-secondary">{count('connections.paste.found', entries.length)}</p>
          <ul className="flex flex-col gap-0.5" data-testid="connection-paste-preview">
            {entries.map((e) => {
              const reason = e.problem ? `connections.paste.problem.${e.problem}` : outcome?.refusals[e.position];
              return (
                <li key={e.position} className="break-words text-mini" data-testid="connection-paste-entry" data-ok={!reason}>
                  <span className="font-medium">{e.name || t('connections.paste.entry', { n: e.position })}</span>
                  {reason && <span className="text-red-500">{`: ${t(reason)}`}</span>}
                </li>
              );
            })}
          </ul>
        </>
      )}
      {good.length > 1 && <p className="text-mini text-app-text-secondary">{t('connections.paste.signatureHint')}</p>}
      <div>
        <Button size="sm" variant="primary" icon={Plus} onClick={good.length > 0 && !saving ? () => void submit() : false} testId="connection-paste-submit">
          {saving ? t('connections.paste.adding') : good.length === 0 ? t('connections.add.title') : count('connections.paste.submit', good.length)}
        </Button>
      </div>
    </div>
  );
}
