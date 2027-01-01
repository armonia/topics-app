/** Why a service is in the state it is, in words: the server sends seconds and kilobytes, a person reads hours and megabytes. */
import { formatMemoryMB } from './formatMemory';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

function lasted(seconds: number, tr: Translate): string {
  const minutes = Math.floor(seconds / 60);
  if (minutes < 1) return tr('systemHealth.lasted.moment');
  const [unit, n] = minutes < 60 ? ['minute', minutes] as const : minutes < 1440 ? ['hour', Math.floor(minutes / 60)] as const : ['day', Math.floor(minutes / 1440)] as const;
  return tr(`systemHealth.lasted.${unit}.${n === 1 ? 'one' : 'many'}`, { n });
}

export function healthReason(service: { reason: string; params?: Record<string, string | number> }, tr: Translate): string {
  const { seconds, sizeKb, ...params } = service.params ?? {};
  return tr(`systemHealth.reason.${service.reason}`, {
    ...params,
    ...(seconds === undefined ? {} : { time: lasted(Number(seconds), tr) }),
    ...(sizeKb === undefined ? {} : { size: formatMemoryMB(Number(sizeKb) / 1024) }),
  });
}
