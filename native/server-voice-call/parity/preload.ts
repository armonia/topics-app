/** Writes the tapes recorded while the copied tests ran. */
import { afterAll, beforeEach } from "bun:test";
import { writeFileSync } from "node:fs";
import { tapes } from "./recorder";

let n = 0;
beforeEach(() => void ((globalThis as any).__tapeLabel = `test ${++n}`));
// the last files' calls are still here when the whole run ends
afterAll(() => writeFileSync(process.env.VOICE_TAPES!, JSON.stringify(tapes)));
