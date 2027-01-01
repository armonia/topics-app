/** The calendar feed: read it or not, the secret address (tried before it is saved) and the two dials. */
import '../../../lib/i18n-settings-parts-words';
import { Calendar } from 'lucide-react';
import { useT } from '../../../hooks/useT';
import { calendarDials, type CalendarDial } from '../../Settings/calendarDials';
import { Button } from '../../../ui/primitives/Button';
import { TextField } from '../../../ui/primitives/Field';
import { Select } from '../../Shared/Select';
import { Switch } from '../../Shared/Switch';
import { NotRead } from '../../Shared/NotRead';
import type { useCalendarSettings } from '../../Settings/useCalendarSettings';
import { TOUCH } from '../EntryRow';
import { Mark } from './Mark';

export function CalendarDetail({ calendar: c }: { calendar: ReturnType<typeof useCalendarSettings> }) {
  const t = useT();
  if (!c.settings) return <NotRead source={{ state: c.failed ? 'failed' : 'reading', reread: c.reread }} testId="settings-calendar-retry" />;
  const typed = c.feedUrl.trim();
  return (
    <div data-testid="settings-calendar" className="flex flex-col gap-4">
      <div className="flex items-start gap-3">
        <Mark icon={Calendar} />
        <div className="min-w-0 flex-1">
          <h3 className="text-title font-semibold text-app-text">{t('scon.calendar')}</h3>
          <p className="text-compact text-app-text-secondary">{t('calendar.feedUrl.how')}</p>
        </div>
        <Switch testId="settings-calendar-switch" checked={c.enabled} disabled={!c.configured} label={t('scon.cal.read')} onChange={(on) => { void c.patch({ calendarEnabled: on }); }} />
      </div>
      <div className="flex flex-wrap items-end gap-2">
        {/* A password field: whoever holds this address reads the calendar. */}
        <TextField
          type="password" label={t('scon.cal.url')} value={c.feedUrl} onChange={c.editUrl} onEnter={() => void c.save()}
          placeholder={c.configured ? t('calendar.feedUrl.set') : t('calendar.feedUrl.placeholder')} verbatim testId="calendar-feed-url"
          className="min-w-0 flex-1 basis-56 coarse:[&_input]:h-11"
        />
        <Button variant="outline" className={TOUCH} testId="calendar-test" onClick={typed && !c.probing ? () => void c.test() : false}>{t('calendar.test')}</Button>
        <Button variant="primary" className={TOUCH} testId="calendar-save" onClick={typed ? () => void c.save() : false}>{t('calendar.save')}</Button>
      </div>
      {c.probe && (
        <p data-testid="calendar-probe" role="status" className={`text-compact ${c.probe.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-700 dark:text-red-400'}`}>
          {c.probe.ok ? t('calendar.probe.ok', { name: c.probe.name ?? t('calendar.unnamed'), n: String(c.probe.events ?? 0) }) : c.probe.error}
        </p>
      )}
      {c.saveError && <p role="alert" className="text-compact text-red-700 dark:text-red-400">{c.saveError}</p>}
      {c.configured && <div><Button variant="danger" className={TOUCH} testId="calendar-forget" onClick={() => void c.forget()}>{t('calendar.forget')}</Button></div>}
      <div className="divide-y divide-app-border border-t border-app-border">
        {calendarDials(c, t).map((d) => <Dial key={d.label} {...d} />)}
      </div>
    </div>
  );
}

function Dial({ label, hint, value, options, onChange }: CalendarDial) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2">
      <span className="min-w-0 flex-1 basis-40">
        <span className="block text-prose text-app-text">{label}</span>
        <span className="block break-words text-compact text-app-text-secondary">{hint}</span>
      </span>
      <Select ariaLabel={label} align="right" value={String(value)} onChange={onChange} options={options} className="min-w-35" />
    </div>
  );
}
