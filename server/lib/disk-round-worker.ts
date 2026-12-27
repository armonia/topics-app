/**
 * One round of the disk measure, asked line by line on stdin and answered on
 * stdout (`disk-round-process.ts`). It ends when stdin does, so it never
 * outlives the server that started it.
 */
import { createInterface } from "node:readline";
import type { RoundAnswer, RoundRequest } from "./disk-round-process";
import { diskScanner } from "./disk-scanner";

const session = diskScanner()?.();

async function answer(request: RoundRequest): Promise<RoundAnswer> {
  if (!session) throw new Error("the disk scanner is not built");
  if (request.op === "begin") {
    session.beginRound(request.keep);
    return {};
  }
  const value = request.op === "read" ? await session.read(...request.args) : await session.scan(...request.args);
  return { value, round: session.round() };
}

for await (const line of createInterface({ input: process.stdin })) {
  const reply = await answer(JSON.parse(line) as RoundRequest)
    .catch((e): RoundAnswer => ({ error: e instanceof Error ? e.message : String(e) }));
  process.stdout.write(`${JSON.stringify(reply)}\n`);
}
process.exit(0);
