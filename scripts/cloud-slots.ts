#!/usr/bin/env bun
/**
 * Measures how many cloud sessions one account accepts at once: opens tiny Haiku
 * sessions in steps (1, 2, 4, 8, ...) and stops at the first refusal, then stops
 * every session it opened. Usage: `bun scripts/cloud-slots.ts <login-dir> <owner/repo> [maxStep]`.
 * Spends plan quota (a few seconds of Haiku per session): run it by hand, never from a test.
 */
import { renewedDirLogin } from "../server/providers/claude-cloud/creds";
import { openCloudApi } from "./cloud-probe";
import { measureCloudSlots } from "../server/providers/claude-cloud/slots";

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
// The same measurement the server runs on its own (`server/providers/claude-cloud/slots.ts`).
const result = await measureCloudSlots(api, { repo, max });
console.log(JSON.stringify(result));
process.exit(0);
