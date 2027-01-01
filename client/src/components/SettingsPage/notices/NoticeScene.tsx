/**
 * THE NOTICE AS IT WILL ARRIVE, on the three places it can: the computer, the
 * phone, the bell. A picture that follows the choices below it, with an example
 * and never a real notice. Where there is room for one, it is the place that is on.
 */
import type { ReactNode } from 'react';
import clsx from 'clsx';
import type { LucideIcon } from 'lucide-react';
import { useLocale, useT } from '../../../hooks/useT';
import type { Wave } from '../useSoundWaves';
import { useNow } from '../useNow';
import { WaveBars } from './WaveBars';

export interface NoticeExample { icon: LucideIcon; title: string; body: string }

const SHEET = 'mt-4.5 h-60 overflow-hidden rounded-t-xl ring-1 ring-app-border';

export function NoticeScene({ example, computer, phone, sound }: {
  example: NoticeExample;
  computer: boolean;
  phone: boolean;
  /** What is heard on the computer; null when nothing is. */
  sound: { name: string; wave: Wave | undefined } | null;
}) {
  const tr = useT();
  const locale = useLocale();
  const now = new Date(useNow(60_000));
  const time = now.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  const day = (length: 'short' | 'long') => now.toLocaleDateString(locale, { weekday: length, day: 'numeric', month: length });
  const Icon = example.icon;
  const phoneOnly = phone && !computer;
  const says = [
    tr(computer ? 'settingsPage.scene.computerYes' : 'settingsPage.scene.computerNo'),
    tr(phone ? 'settingsPage.scene.phoneYes' : 'settingsPage.scene.phoneNo'),
    tr('settingsPage.scene.bell'),
  ].join('. ');
  return (
    <div
      role="img" aria-label={says} data-testid="notice-scene" data-computer={computer} data-phone={phone}
      className="grid h-54 grid-cols-1 gap-5 overflow-hidden rounded-t-lg bg-black/10 px-5 text-compact text-app-text @xl:grid-cols-[minmax(0,1.5fr)_11rem] @3xl:grid-cols-[minmax(0,1.5fr)_11rem_minmax(0,1fr)] dark:bg-black/30"
    >
      <Place on={computer} off={tr('settingsPage.scene.computerNo')} className={phoneOnly ? 'hidden @xl:block' : ''}>
        <div className={clsx(SHEET, 'bg-surface/45')}>
          <div className="flex h-5.5 items-center justify-end gap-3 bg-surface/55 px-2.5 text-mini text-app-text-secondary"><span>{day('short')}</span><span>{time}</span></div>
          <div className="ml-auto max-w-82 p-3">
            <Banner example={example} on={computer} when={tr('settingsPage.scene.now')} />
            {computer && sound && (
              <div className="mt-2.5 flex items-center justify-end gap-2 text-app-text-secondary">
                {sound.wave && <WaveBars wave={sound.wave} className="h-5.5 w-10" />}
                <span className="truncate">{sound.name}</span>
              </div>
            )}
          </div>
        </div>
      </Place>
      <Place on={phone} off={tr('settingsPage.scene.phoneNo')} className={phoneOnly ? 'mx-auto w-44 @xl:mx-0 @xl:w-auto' : 'hidden @xl:block'}>
        <div className="mt-4.5 h-64 rounded-t-3xl bg-surface/35 px-2 pt-5 text-center ring-4 ring-surface">
          <div className="text-mini">{day('long')}</div>
          <div className="mb-3.5 text-display font-semibold leading-tight tabular-nums">{time}</div>
          <Banner example={example} on={phone} small />
        </div>
      </Place>
      <div className="hidden min-w-0 @3xl:block">
        <div className={clsx(SHEET, 'bg-surface p-2 shadow-lg')}>
          <div className="px-2 pb-2 pt-1 text-mini text-app-text-secondary">{tr('settingsPage.scene.always')}</div>
          <div className="flex gap-2.5 rounded-lg bg-app-hover px-2.5 py-2">
            <Icon size={15} className="mt-0.5 flex-none text-app-text-secondary" />
            <span className="min-w-0">
              <b className="block truncate font-semibold">{example.title}</b>
              <span className="text-app-text-secondary">{example.body}</span>
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

function Place({ on, off, className, children }: { on: boolean; off: string; className?: string; children: ReactNode }) {
  return (
    <div className={clsx('relative min-w-0', className)}>
      {children}
      {!on && <span className="absolute inset-x-3 bottom-8 top-24 flex items-center justify-center text-center text-app-text-secondary">{off}</span>}
    </div>
  );
}

function Banner({ example, on, when, small = false }: { example: NoticeExample; on: boolean; when?: string; small?: boolean }) {
  return (
    <div className={clsx(
      'flex text-left leading-snug shadow-lg transition-[opacity,transform] duration-base motion-reduce:transition-none bg-surface',
      small ? 'gap-2 rounded-xl px-2 py-2 text-mini' : 'gap-2.5 rounded-xl px-3 py-2.5',
      !on && '-translate-y-2.5 opacity-0',
    )}
    >
      <span className={clsx('flex flex-none items-center justify-center bg-primary font-bold text-on-primary', small ? 'h-5.5 w-5.5 rounded-md' : 'h-8 w-8 rounded-lg text-body-lg')}>T</span>
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-1.5">
          <b className="min-w-0 flex-1 truncate font-semibold">{example.title}</b>
          {when && <span className="flex-none text-mini text-app-text-secondary">{when}</span>}
        </span>
        <span className="block">{example.body}</span>
      </span>
    </div>
  );
}
