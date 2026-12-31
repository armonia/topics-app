import '../../lib/i18n-disk-words';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { Button, RowButton } from '@/ui/primitives/Button';
import { useT } from '../../hooks/useT';
import { diskApi } from '../../lib/apiDisk';
import { formatSize } from '../Browser/downloadsModel';
import type { DiskEntry, DiskFolder, DiskGrowth, DiskMachines, DiskMap, DiskSpaceState, DiskVolume, DiskWriter } from '../../../../shared/disk-map';

/** While something is being measured or a node has not answered yet. */
const BUSY_POLL_MS = 3_000;
const IDLE_POLL_MS = 30_000;

const size = (bytes: number) => formatSize(bytes) ?? '';
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
/** A finger needs the 44px a compact control does not have. */
const TOUCH = 'coarse:min-h-11 coarse:px-3';

/**
 * DISK SPACE: for each machine and disk, what takes the space, down to the
 * folder, what grew and what can be freed. It opens on the last saved measure.
 * The part no folder explains is its own line, never folded into a use.
 */
export function DiskSection() {
  const t = useT();
  const [state, setState] = useState<DiskSpaceState | null>(null);
  const [disks, setDisks] = useState<DiskMachines | null>(null);
  const [machine, setMachine] = useState('local');
  const [failed, setFailed] = useState(false);
  const alive = useRef(true);

  const load = useCallback(async () => {
    await Promise.all([
      diskApi.read().then((next) => { if (alive.current) setState(next); }),
      diskApi.machines().then((next) => { if (alive.current) setDisks(next); }),
    ]).catch(() => {});
  }, []);
  /** An action, then what is true after it, whether it went through or not. */
  const act = useCallback(async (run: () => Promise<unknown>) => {
    const done = await run().then(() => true, () => false);
    await load();
    return done;
  }, [load]);

  useEffect(() => {
    alive.current = true;
    void load();
    return () => { alive.current = false; };
  }, [load]);

  const busy = !!state && !!disks && (state.measuring || disks.map.measuring || disks.peers.some((p) => p.state === 'waiting'));
  useEffect(() => {
    const id = setInterval(() => { void load(); }, busy ? BUSY_POLL_MS : IDLE_POLL_MS);
    return () => clearInterval(id);
  }, [busy, load]);

  if (!state || !disks?.map) return null;
  const { peers } = disks;
  const peer = peers.find((p) => p.machineId === machine) ?? null;
  const map = peer ? peer.map : disks.map;
  const machines = [{ id: 'local', name: t('disk.thisComputer') }, ...peers.map((p) => ({ id: p.machineId, name: p.name }))];

  return (
    <div className="space-y-4" data-testid="disk-space">
      <p className="text-compact leading-relaxed text-app-text-muted">{t('disk.blurb')}</p>

      {machines.length > 1 && (
        <div className="flex flex-wrap gap-1.5">
          {machines.map((m) => (
            <Button
              key={m.id}
              size="compact"
              variant={(peer?.machineId ?? 'local') === m.id ? 'primary' : 'outline'}
              pressed={(peer?.machineId ?? 'local') === m.id}
              testId="disk-machine"
              className={TOUCH}
              onClick={() => setMachine(m.id)}
            >
              {m.name}
            </Button>
          ))}
        </div>
      )}

      {peer && peer.state !== 'ok' && <p className="text-compact text-app-text-muted" data-testid="disk-peer-state">{t(`disk.peer.${peer.state}`)}</p>}

      {map && (
        <>
          {map.paused && <p className="text-compact text-app-text-muted" data-testid="disk-paused">{t('disk.paused')}</p>}
          {map.measuring && map.progress && <p className="text-compact text-app-text-muted" data-testid="disk-progress">{t('disk.progress', map.progress)}</p>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-mini text-app-text-muted" data-testid="disk-measured-at">
              {map.measuredAt ? t('disk.measuredAt', { when: when(map.measuredAt) }) : t('disk.neverMeasured')}
            </span>
            {!peer && map.measuring && (
              <Button size="compact" variant="outline" testId="disk-stop" className={TOUCH} onClick={() => { void act(diskApi.stop); }}>
                {t('disk.stop')}
              </Button>
            )}
            {!peer && !map.measuring && (
              <Button size="compact" variant="outline" testId="disk-measure" className={TOUCH} onClick={busy ? false : () => { void act(diskApi.measure); }}>
                {state.measuring ? t('disk.measuring') : t('disk.measure')}
              </Button>
            )}
          </div>
          {!map.scanner && <p className="text-compact text-app-text-muted">{t('disk.noScanner')}</p>}
          {map.volumes.map((volume) => <Volume key={volume.mount} volume={volume} />)}
          <Growth map={map} />
        </>
      )}

      {peer
        ? <p className="text-mini text-app-text-muted">{t('disk.remote')}</p>
        : (
          <Clearable
            entries={state.entries}
            failed={failed}
            busy={state.measuring}
            onClear={(id) => { setFailed(false); void act(() => diskApi.clear(id)).then((ok) => { if (!ok && alive.current) setFailed(true); }); }}
          />
        )}
    </div>
  );
}

function Volume({ volume }: { volume: DiskVolume }) {
  const t = useT();
  return (
    <section className="space-y-1.5 border-t border-app-border pt-3" data-testid="disk-volume" data-mount={volume.mount}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="break-all text-compact font-medium text-app-text">{volume.mount}</span>
        <span className="text-mini text-app-text-muted" data-testid="disk-free">{t('disk.free', { free: size(volume.freeBytes), total: size(volume.totalBytes) })}</span>
      </div>
      <ul className="space-y-0.5">
        {volume.uses.map((use) => (
          <Row key={use.use} testId="disk-use" id={use.use} label={t(`disk.use.${use.use}`)} bytes={use.bytes} total={volume.usedBytes} note={use.partial && use.bytes !== null ? t('disk.partly') : undefined}>
            {use.folders.map((folder) => <Folder key={folder.path} folder={folder} total={volume.usedBytes} />)}
          </Row>
        ))}
        <Row testId="disk-unmeasured" label={t('disk.unmeasured')} bytes={volume.unmeasuredBytes} total={volume.usedBytes} unmeasured />
      </ul>
      {volume.overcountBytes > 0 && <p className="text-mini text-app-text-muted">{t('disk.overcount', { size: size(volume.overcountBytes) })}</p>}
    </section>
  );
}

/** One line with its share of the used space as a bar; with children it opens. */
function Row({ label, bytes, total, note, unmeasured, testId, id, children }: {
  label: string; bytes: number | null; total: number; note?: string; unmeasured?: boolean; testId: string; id?: string; children?: React.ReactNode[];
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const opens = !!children?.length;
  const share = bytes === null || total <= 0 ? 0 : Math.min(100, (bytes / total) * 100);
  const head = (
    <span className="flex w-full min-w-0 flex-col gap-0.5">
      <span className="flex items-center gap-1.5">
        <ChevronRight size={12} className={`flex-shrink-0 text-app-text-muted transition-transform ${open ? 'rotate-90' : ''} ${opens ? '' : 'invisible'}`} />
        <span className="min-w-0 flex-1 break-all text-compact text-app-text">{label}</span>
        <span className="flex-shrink-0 text-compact tabular-nums text-app-text">{bytes === null ? t('disk.unreadable') : size(bytes)}</span>
      </span>
      <span className="ml-4.5 block h-1.5 overflow-hidden rounded-full bg-app-text-muted/15" aria-hidden="true">
        <span className={`block h-full rounded-full ${unmeasured ? 'bg-app-text-muted/50' : 'bg-primary'}`} style={{ width: `${share}%` }} />
      </span>
      {note && <span className="ml-4.5 text-mini break-words text-app-text-muted">{note}</span>}
    </span>
  );
  return (
    <li data-testid={testId} data-use={id}>
      {opens
        ? <RowButton aria-expanded={open} onClick={() => setOpen(!open)} className="rounded-md py-1">{head}</RowButton>
        : <div className="py-1">{head}</div>}
      {open && <ul className="ml-3 space-y-0.5 border-l border-app-border pl-2">{children}</ul>}
    </li>
  );
}

function Folder({ folder, total }: { folder: DiskFolder; total: number }) {
  const t = useT();
  const note = [
    when(folder.measuredAt),
    folder.reclaimBytes === null ? null : t('disk.frees', { size: size(folder.reclaimBytes) }),
    folder.unreadable > 0 && folder.bytes !== null ? t('disk.partly') : null,
  ].filter(Boolean).join(' · ');
  const children = folder.children.map((child) => <Folder key={child.path} folder={child} total={total} />);
  if (folder.rest) {
    children.push(<Row key="rest" testId="disk-rest" label={t('disk.rest', { count: folder.rest.count })} bytes={folder.rest.bytes} total={total} />);
  }
  return (
    <Row testId="disk-folder" label={folder.name} bytes={folder.bytes} total={total} note={note}>
      {children}
    </Row>
  );
}

function writerText(writer: DiskWriter | null, t: ReturnType<typeof useT>): string {
  if (!writer) return '';
  return [
    writer.project,
    writer.card && t('disk.writer.card', { title: writer.card.title }),
    writer.chat && t('disk.writer.chat', { name: writer.chat.name }),
  ].filter(Boolean).join(' · ');
}

function Growth({ map }: { map: DiskMap }) {
  const t = useT();
  // Two measures a few minutes apart say nothing about a day.
  const changed = map.volumes.filter((v) => v.grownBytes !== null && !!v.sinceHours);
  if (map.growth.length === 0 && changed.length === 0) return null;
  const hours = changed[0]?.sinceHours ?? map.growth[0]?.sinceHours ?? 24;
  const signed = (bytes: number) => `${bytes < 0 ? '−' : '+'}${size(Math.abs(bytes))}`;
  return (
    <section className="space-y-1.5 border-t border-app-border pt-3" data-testid="disk-growth">
      <span className="text-compact font-medium text-app-text">{t('disk.grew', { hours })}</span>
      {changed.map((v) => (
        <p key={v.mount} className="text-mini text-app-text-muted">
          {v.mount} · {t('disk.grew.total', { size: signed(v.grownBytes!), unmeasured: signed(v.unmeasuredGrownBytes ?? 0) })}
        </p>
      ))}
      <ul className="space-y-1">{map.growth.map((g) => <Grown key={g.path} growth={g} />)}</ul>
    </section>
  );
}

function Grown({ growth }: { growth: DiskGrowth }) {
  const t = useT();
  const who = writerText(growth.writer, t);
  return (
    <li className="flex items-start gap-2" data-testid="disk-grown">
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="break-all text-compact text-app-text">{growth.path}</span>
        {who && <span className="text-mini break-words text-app-text-muted">{who}</span>}
      </span>
      <span className="flex-shrink-0 text-compact tabular-nums text-app-text">+{size(growth.bytes)}</span>
    </li>
  );
}

/** The entries of the one rule of what may be cleared: a button where it holds, the reason where it does not. */
function Clearable({ entries, busy, failed, onClear }: { entries: DiskEntry[]; busy: boolean; failed: boolean; onClear: (id: string) => void }) {
  const t = useT();
  const shown = entries.filter((e) => (e.bytes ?? 0) > 0).sort((a, b) => b.bytes! - a.bytes!);
  if (shown.length === 0) return null;
  return (
    <section className="space-y-1.5 border-t border-app-border pt-3" data-testid="disk-clearable">
      <span className="text-compact font-medium text-app-text">{t('disk.clearable')}</span>
      {failed && <p className="text-compact text-red-600 dark:text-red-400">{t('disk.clearFailed')}</p>}
      <ul className="space-y-1">
        {shown.map((e) => (
          <li key={e.id} className="flex items-center gap-2 py-0.5" data-testid="disk-entry" data-entry={e.id}>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="break-words text-compact text-app-text">
                {e.id === 'attachments' || e.id === 'topics-temp' ? t(`disk.entry.${e.id}`) : e.label} · {size(e.bytes!)}
              </span>
              <span className="text-mini break-words text-app-text-muted">
                {[t(`disk.effect.${e.effect}`), e.shownOnly ? t(`disk.kept.${e.shownOnly}`) : null, e.measuredAt ? when(e.measuredAt) : null].filter(Boolean).join(' · ')}
              </span>
            </span>
            {e.command && !e.shownOnly && (
              <Button size="compact" variant="outline" testId="disk-entry-clear" className={TOUCH} title={busy ? undefined : e.command} onClick={busy ? false : () => onClear(e.id)}>
                {t('disk.clear')}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
