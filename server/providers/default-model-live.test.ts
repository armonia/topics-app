/**
 * The default model of both agent engines follows the saved setting while the
 * server runs. Each engine is built once at boot with a copy of the setting;
 * on 22/12 the successor follow moved it from 5.5 to 5.6 and the native engine
 * kept declaring, and running its one-shot calls on, the old copy.
 *
 * @covers MSEL-14
 */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { closeDatabase, initDatabase } from "../../scripts/lib/db/db";
import { updateAppSettings } from "../services/app-settings";
import { ClaudeCodeProvider } from "./claude-code";
import { NativeProvider } from "./native/provider";

const BOOT = "claude-opus-5-5";
const MOVED = "claude-opus-5-6";
let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "topics-live-default-"));
  initDatabase(root);
});
afterAll(() => {
  closeDatabase();
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => updateAppSettings({ claudeModel: BOOT }));

const engines = {
  topics: () => new NativeProvider({ type: "native", model: BOOT }),
  "claude-code": () => new ClaudeCodeProvider({ type: "claude-code", model: BOOT }),
};

for (const [name, build] of Object.entries(engines)) {
  test(`${name}: a setting moved after boot is the default at once, for chats and one-shot calls`, () => {
    const engine = build();
    expect(engine.defaultModel()).toBe(BOOT);
    updateAppSettings({ claudeModel: MOVED });
    expect(engine.defaultModel()).toBe(MOVED);
    expect(engine.completionModel()).toBe(MOVED);
    expect(engine.completionModel({ model: "claude-haiku-5-5" })).toBe("claude-haiku-5-5");
  });
}
