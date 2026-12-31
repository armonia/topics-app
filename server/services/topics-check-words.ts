/** The numbers of the self-check as a person reads them: Italian decimals, the right singular, days once the hours are many. */
const number = new Intl.NumberFormat("it-IT", { maximumFractionDigits: 1 });

export const counted = (n: number, one: string, many: string): string => `${number.format(n)} ${n === 1 ? one : many}`;

const tenths = (hours: number) => Math.round(hours * 10) / 10;
export const hourWords = (hours: number): string => counted(tenths(hours), "ora", "ore");

/** «2,5 ore perse», and from two days on «46 giorni persi». */ // allow-italian: the words it writes
export function lostWords(hours: number): string {
  if (hours >= 48) return `${number.format(Math.round(hours / 24))} giorni persi`; // allow-italian: self-check row
  return counted(tenths(hours), "ora persa", "ore perse"); // allow-italian: self-check row
}
