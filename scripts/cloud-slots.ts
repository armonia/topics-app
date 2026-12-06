#!/usr/bin/env bun
/**
 * Measures how many cloud sessions one account accepts at once: opens tiny Haiku
 * sessions in steps (1, 2, 4, 8, ...) and stops at the first refusal, then stops
 * every session it opened. Usage: `bun scripts/cloud-slots.ts <login-dir> <owner/repo> [maxStep]`.
 * Spends plan quota (a few seconds of Haiku per session): run it by hand, never from a test.
 */
import { renewedDirLogin } from "../server/providers/claude-cloud/creds";
import { openCloudApi } from "./cloud-probe";

const [dir, repo, maxArg] = process.argv.slice(2);
if (!dir || !repo) {
  console.error("usage: bun scripts/cloud-slots.ts <login-dir> <owner/repo> [maxSessions=16]");
  process.exit(2);
}
const max = Number(maxArg ?? 16);
const login = await renewedDirLogin(dir);
const bound = login ? await openCloudApi(dir, login) : null;
if (!bound) {
  console.error("no usable login in that folder");
  process.exit(1);
}
const { api } = bound;
const env = await api.defaultEnvironmentId();
const open: string[] = [];
let refusal: string | null = null;
const started = Date.now();
for (let target = 1; !refusal && open.length < max; target = Math.min(target * 2, max)) {
  while (open.length < target && !refusal) {
    try {
      open.push(await api.createSession({
        title: `slot probe ${open.length + 1}`,
        prompt: "Reply with the single word ok. Use no tools.",
        source: { repo, revision: "main" },
        deliveryBranch: `slot-probe/${Date.now()}-${open.length}`,
        model: "claude-haiku-4-5",
        environmentId: env.id,
      }));
    } catch (err) {
      refusal = err instanceof Error ? err.message : String(err);
    }
  }
  const states = await Promise.all(open.map((s) => api.getSession(s).then((x) => x.session_status).catch(() => "?")));
  console.log(`step ${target}: ${open.length} open, states ${JSON.stringify(Object.fromEntries([...new Set(states)].map((k) => [k, states.filter((x) => x === k).length])))} at ${Math.round((Date.now() - started) / 1000)}s`);
  if (target >= max) break;
}
await Promise.all(open.map((s) => api.stopSession(s).catch(() => undefined)));
console.log(JSON.stringify({ accepted: open.length, refusal }));
process.exit(0);
