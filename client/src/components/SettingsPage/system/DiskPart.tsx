/**
 * DISK SPACE with the rows of the page: each disk and what takes it, what grew
 * and what can be freed. Reads and gestures are those of the panel
 * (`useDiskSpace`), and so are the folder rows.
 */
import { useT } from '../../../hooks/useT';
import '../../../lib/i18n-disk-words';
import { DANGER_TEXT } from '../../../lib/popoverStyles';
import { diskApi } from '../../../lib/apiDisk';
import { Button } from '../../../ui/primitives/Button';
import { SettingGroup, SettingLine } from '../../../ui/settings/SettingList';
import { NotRead } from '../../Shared/NotRead';
import { Segmented } from '../../Shared/Segmented';
import { Folder, Grown, Row } from '../../Settings/DiskSection';
import { size, when } from '../../Settings/diskFormat';
import type { useDiskSpace } from '../../Settings/useDiskSpace';
import { Said, ShareBar } from './rows';

export function DiskPart({ disk }: { disk: ReturnType<typeof useDiskSpace> }) {
  const t = useT();
  const { state, disks, machine, setMachine, failed, unread, busy, load, act, clear } = disk;
  const title = t('settingsPage.item.diskSpace');
  if (!state || !disks?.map) {
    return (
      <SettingGroup title={title}>
        <NotRead source={{ state: unread ? 'failed' : 'reading', reread: load }} testId="settings-disk-retry" />
      </SettingGroup>
    );
  }
  const peer = disks.peers.find((p) => p.machineId === machine) ?? null;
  const map = peer ? peer.map : disks.map;
  const machines = [{ id: 'local', name: t('disk.thisComputer') }, ...disks.peers.map((p) => ({ id: p.machineId, name: p.name }))];
  const grown = map?.volumes.filter((v) => v.grownBytes !== null && !!v.sinceHours) ?? [];
  const hours = grown[0]?.sinceHours ?? map?.growth[0]?.sinceHours ?? 24;
  const signed = (bytes: number) => `${bytes < 0 ? '−' : '+'}${size(Math.abs(bytes))}`;
  const clearable = peer ? [] : state.entries.filter((e) => (e.bytes ?? 0) > 0).sort((a, b) => b.bytes! - a.bytes!);

  return (
    <div className="flex flex-col gap-7" data-testid="settings-disk">
      <SettingGroup
        title={title}
        description={(
          <span data-testid="disk-measured-at">
            {!map ? null : map.measuredAt ? t('disk.measuredAt', { when: when(map.measuredAt) }) : t('disk.neverMeasured')}
          </span>
        )}
        actions={map && !peer && (map.measuring ? (
          <Button size="compact" variant="outline" testId="disk-stop" className="coarse:h-11" onClick={() => { void act(diskApi.stop); }}>{t('disk.stop')}</Button>
        ) : (
          <Button size="compact" variant="outline" testId="disk-measure" className="coarse:h-11" onClick={busy ? false : () => { void act(diskApi.measure); }}>
            {state.measuring ? t('disk.measuring') : t('disk.measure')}
          </Button>
        ))}
      >
        {machines.length > 1 && (
          <div className="overflow-x-auto px-3.5 py-2">
            <Segmented
              value={peer?.machineId ?? 'local'} options={machines.map((m) => ({ value: m.id, label: m.name }))}
              onChange={setMachine} ariaLabel={title} testId="disk-machine" className="coarse:min-h-11"
            />
          </div>
        )}
        {peer && peer.state !== 'ok' && <div data-testid="disk-peer-state"><Said>{t(`disk.peer.${peer.state}`)}</Said></div>}
        {map?.paused && <div data-testid="disk-paused"><Said>{t('disk.paused')}</Said></div>}
        {map && !map.scanner && <Said>{t('disk.noScanner')}</Said>}
        {map && map.volumes.length === 0 && <Said testId="settings-disk-empty">{t('settingsSystem.disk.empty')}</Said>}
        {map?.volumes.map((volume) => (
          <div key={volume.mount} data-testid="disk-volume" data-mount={volume.mount} className="px-3.5 py-2.5">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="min-w-0 break-all text-prose text-app-text">{volume.mount}</span>
              <span data-testid="disk-free" className="text-compact tabular-nums text-app-text-secondary">{t('settingsSystem.disk.volume', { free: size(volume.freeBytes), total: size(volume.totalBytes) })}</span>
            </div>
            <div className="my-1.5"><ShareBar pct={volume.totalBytes > 0 ? (volume.usedBytes / volume.totalBytes) * 100 : null} /></div>
            <ul className="space-y-0.5">
              {volume.uses.map((use) => (
                <Row key={use.use} testId="disk-use" id={use.use} label={t(`disk.use.${use.use}`)} bytes={use.bytes} total={volume.usedBytes} note={use.partial && use.bytes !== null ? t('disk.partly') : undefined}>
                  {use.folders.map((folder) => <Folder key={folder.path} folder={folder} total={volume.usedBytes} />)}
                </Row>
              ))}
              <Row testId="disk-unmeasured" label={t('disk.unmeasured')} bytes={volume.unmeasuredBytes} total={volume.usedBytes} unmeasured />
            </ul>
            {volume.overcountBytes > 0 && <p className="text-mini text-app-text-secondary">{t('disk.overcount', { size: size(volume.overcountBytes) })}</p>}
          </div>
        ))}
        {peer && <Said>{t('disk.remote')}</Said>}
      </SettingGroup>

      {map && (map.growth.length > 0 || grown.length > 0) && (
        <SettingGroup title={t('disk.grew', { hours })}>
          <div data-testid="disk-growth" className="space-y-1 px-3.5 py-2.5">
            {grown.map((v) => (
              <p key={v.mount} className="break-words text-compact text-app-text-secondary">
                {v.mount} · {t('disk.grew.total', { size: signed(v.grownBytes!), unmeasured: signed(v.unmeasuredGrownBytes ?? 0) })}
              </p>
            ))}
            <ul className="space-y-1">{map.growth.map((g) => <Grown key={g.path} growth={g} />)}</ul>
          </div>
        </SettingGroup>
      )}

      {clearable.length > 0 && (
        <SettingGroup title={t('disk.clearable')}>
          <div data-testid="disk-clearable" className="divide-y divide-app-border">
            {failed && <p role="alert" className={`px-3.5 py-2.5 text-compact ${DANGER_TEXT}`}>{t('disk.clearFailed')}</p>}
            {clearable.map((e) => {
              const name = e.id === 'attachments' || e.id === 'topics-temp' ? t(`disk.entry.${e.id}`) : e.label;
              return (
                <div key={e.id} data-testid="disk-entry" data-entry={e.id}>
                  <SettingLine
                    label={<span className="break-words">{name} · {size(e.bytes!)}</span>}
                    hint={[t(`disk.effect.${e.effect}`), e.shownOnly ? t(`disk.kept.${e.shownOnly}`) : null, e.measuredAt ? when(e.measuredAt) : null].filter(Boolean).join(' · ')}
                    control={e.command && !e.shownOnly ? (
                      <Button size="compact" variant="outline" testId="disk-entry-clear" className="coarse:h-11" label={t('settingsSystem.disk.clearName', { name })} title={state.measuring ? undefined : e.command} onClick={state.measuring ? false : () => clear(e.id)}>
                        {t('disk.clear')}
                      </Button>
                    ) : null}
                  />
                </div>
              );
            })}
          </div>
        </SettingGroup>
      )}
    </div>
  );
}
