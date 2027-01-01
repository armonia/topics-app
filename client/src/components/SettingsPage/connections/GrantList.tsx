/** The «always allow» rules, each with the gesture that takes it back. */
import { useT } from '../../../hooks/useT';
import type { ToolGrant } from '../../../lib/api';
import { Button } from '../../../ui/primitives/Button';
import { EntryRow, TOUCH } from '../EntryRow';

export function GrantList({ grants, busy, onRevoke }: { grants: ToolGrant[]; busy: string | null; onRevoke: (pattern: string) => void }) {
  const tr = useT();
  return (
    <ul data-testid="tool-grant-list" className="divide-y divide-app-border rounded-lg border border-app-border">
      {grants.map((g) => (
        <li key={g.pattern} data-testid={`tool-grant-${g.pattern}`}>
          <EntryRow title={<span className="min-w-0 break-all font-mono text-compact">{g.pattern}</span>}>
            <Button variant="danger" className={TOUCH} label={tr('scon.allowed.revokeName', { name: g.pattern })} testId={`tool-grant-revoke-${g.pattern}`} onClick={busy === g.pattern ? false : () => onRevoke(g.pattern)}>{tr('scon.allowed.revoke')}</Button>
          </EntryRow>
        </li>
      ))}
    </ul>
  );
}
