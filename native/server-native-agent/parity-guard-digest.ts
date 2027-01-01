/** How the guard tests keep many of Bun's answers small in their `.cases.json`. */
import type { fixture } from "./parity-guard-verdicts";

/** A short hash of a value, the run's own folders taken out of it. */
export const digester = (fx: ReturnType<typeof fixture>) => (value: unknown): string => {
  const text = JSON.stringify(value ?? null).replaceAll(fx.base, "<base>").replaceAll(fx.tmp, "<tmp>");
  return new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 8);
};

/** Few distinct answers, many times: each is kept once, then one index per call. */
export const packed = <T>(answers: T[]) => {
  const values = [...new Map(answers.map((a) => [JSON.stringify(a), a])).values()];
  const at = new Map(values.map((v, i) => [JSON.stringify(v), i]));
  return { values, at: answers.map((a) => at.get(JSON.stringify(a))!).join(" ") };
};

export const unpacked = <T>({ values, at }: { values: T[]; at: string }): T[] => (at ? at.split(" ").map((i) => values[Number(i)]!) : []);
