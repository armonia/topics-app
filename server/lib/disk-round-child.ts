/**
 * THE PROCESS OF ONE ROUND (`disk-scanner.ts` starts it). The plan is the first
 * line in; out go each root as it is read and a "tick" after each slice, which
 * waits for the next line. It ends with the round, or when the server is gone.
 */
import { createInterface } from "node:readline";
import type { RoundPlan } from "./disk-scanner";
import { loadNativeModule, nativeModuleLoadError } from "./native-addon";

const SLICE_MS = 2_000;

export async function runDiskRoundChild(): Promise<void> {
  const Round = loadNativeModule()?.DiskRound;
  if (!Round) throw new Error(nativeModuleLoadError());
  const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const say = (message: unknown) => new Promise<void>((done) => { process.stdout.write(`${JSON.stringify(message)}\n`, () => done()); });
  const first = await input.next();
  if (first.done) return;
  const round = new Round(JSON.parse(first.value) as RoundPlan);
  for (;;) {
    const step = round.step(SLICE_MS);
    for (const { index, node } of step.finished) await say({ root: index, node: node ?? null });
    if (step.done) break;
    await say({ tick: true });
    if ((await input.next()).done) break;
  }
  await say({ done: true });
  process.stdin.destroy();
}
