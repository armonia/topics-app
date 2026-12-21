/** @covers SUBAGENT-41 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chainCapUsd, childCapUsd, DEFAULT_CHILD_CAP_USD, DEFAULT_PARENT_CAP_USD, parentCapUsd } from "./native-subagent-spend";

let dir = "";
let file = "";
const keys = ["TOPICS_SUBAGENT_CAPS_FILE", "TOPICS_SUBAGENT_CAP_USD", "TOPICS_SUBAGENT_PARENT_CAP_USD", "TOPICS_SUBAGENT_CHAIN_CAP_USD"];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of keys) { saved[k] = process.env[k]; delete process.env[k]; }
  dir = mkdtempSync(join(tmpdir(), "caps-"));
  file = join(dir, "subagent-caps.json");
  process.env.TOPICS_SUBAGENT_CAPS_FILE = file;
});
afterEach(() => {
  for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(dir, { recursive: true, force: true });
});

const write = (body: string, t: number) => { writeFileSync(file, body); utimesSync(file, t, t); };

test("no file: env, then default", () => {
  expect(parentCapUsd()).toBe(DEFAULT_PARENT_CAP_USD);
  process.env.TOPICS_SUBAGENT_PARENT_CAP_USD = "70";
  expect(parentCapUsd()).toBe(70);
});

test("the file wins over env and counts without a restart", () => {
  process.env.TOPICS_SUBAGENT_PARENT_CAP_USD = "70";
  write(JSON.stringify({ parent: 300, child: 120 }), 1000);
  expect(parentCapUsd()).toBe(300);
  expect(childCapUsd()).toBe(120);
  expect(chainCapUsd()).toBeGreaterThan(0);
  write(JSON.stringify({ parent: 500 }), 2000);
  expect(parentCapUsd()).toBe(500);
  expect(childCapUsd()).toBe(DEFAULT_CHILD_CAP_USD);
});

test("broken JSON or bad fields fall back, never switch a cap off", () => {
  write("{not json", 3000);
  expect(parentCapUsd()).toBe(DEFAULT_PARENT_CAP_USD);
  write(JSON.stringify({ parent: -5, child: "x" }), 4000);
  expect(parentCapUsd()).toBe(DEFAULT_PARENT_CAP_USD);
  expect(childCapUsd()).toBe(DEFAULT_CHILD_CAP_USD);
});

test("zero in the file turns that cap off, as in env", () => {
  write(JSON.stringify({ parent: 0 }), 5000);
  expect(parentCapUsd()).toBe(0);
});
