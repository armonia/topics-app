/**
 * app-settings store + resolvers (env-var audit, Phase B).
 *
 * Proves the resolution chain `setting ?? env ?? default`:
 *   • a value SET from the UI (DB column) wins;
 *   • otherwise the env var is honoured;
 *   • otherwise the built-in default.
 * The DB is an in-memory copy of the real migrations so migration 054's schema
 * (and the singleton seed row) exist exactly as they will in production.
 *
 * @covers APPSET-01
 */

import { describe, expect, test, beforeAll, afterAll, beforeEach } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { initDatabase, closeDatabase, getDatabase } from "../../scripts/lib/db/db";
import { DEFAULT_AGENT_RUNTIME } from "../../shared/types";
import {
  getAppSettings,
  updateAppSettings,
  resolveAiProvider,
  resolveClaudeModel,
  resolveClaudeMaxTokens,
  resolveCodexApprovalMode,
  resolveClaudeCodeEnabled,
  resolveAgentRuntime,
  settingClaudeEffort,
  resolveWorktreeRootSetting,
  resolveWorktreeMaxPerProject,
  resolveWorktreeDiskFloorGb,
  resolveCargoTargetMode,
  resolveGcForeign,
  resolveWorktreeAbandonDays,
  resolveTaskSubagentModel,
  readAppSettings,
} from "./app-settings";
import { resolveWorktreeGcMode } from "./worktree-gc-mode";

let tmpRoot: string;
const ENV_KEYS = [
  "AI_PROVIDER", "CLAUDE_MODEL", "CLAUDE_MAX_TOKENS",
  "CODEX_APPROVAL_MODE", "CLAUDE_CODE_ENABLED", "TOPICS_AGENT_RUNTIME",
] as const;
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "app-settings-test-"));
  const migDir = join(tmpRoot, "runtime", "db", "migrations");
  mkdirSync(migDir, { recursive: true });
  const realMigDir = join(import.meta.dir, "..", "db", "migrations");
  for (const f of readdirSync(realMigDir)) {
    if (!f.endsWith(".sql")) continue;
    writeFileSync(join(migDir, f), readFileSync(join(realMigDir, f), "utf-8"));
  }
    initDatabase(tmpRoot);
  for (const k of ENV_KEYS) saved[k] = process.env[k];
});

afterAll(() => {
  try { closeDatabase(); } catch { /* best-effort: DB may already be closed */ }
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best-effort: temp dir may already be gone */ }
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  // Reset every override so each test starts from a clean singleton row.
    updateAppSettings({
    aiProvider: null, claudeModel: null, claudeMaxTokens: null, claudeEffort: null,
    openaiModel: null, openaiMaxTokens: null, codexModel: null, codexReasoningEffort: null,
    claudeCodePermissionMode: null, codexApprovalMode: null, claudeCodeEnabled: null,
    agentRuntime: null,
    firstRunDoneAt: null,
    worktreeRoot: null, worktreeMaxPerProject: null, worktreeDiskFloorGb: null,
    cargoTargetMode: null, gcForeign: null, worktreeGcMode: null, worktreeAbandonDays: null, worktreeQuarantineDays: null,
  });
});

describe("singleton row", () => {
  test("starts all-null (behaviour = env/default)", () => {
    const s = getAppSettings();
    expect(s.aiProvider).toBeNull();
    expect(s.claudeModel).toBeNull();
    expect(s.claudeCodeEnabled).toBeNull();
  });

  test("updateAppSettings persists and round-trips the boolean flag", () => {
    const s = updateAppSettings({ claudeCodeEnabled: true, claudeModel: "claude-opus-4-8" });
    expect(s.claudeCodeEnabled).toBe(true);
    expect(getAppSettings().claudeModel).toBe("claude-opus-4-8");
    updateAppSettings({ claudeCodeEnabled: false });
    expect(getAppSettings().claudeCodeEnabled).toBe(false);
  });

  test("the throwing reader selects every column it maps (quota unit and quarantine days round-trip)", () => {
    updateAppSettings({ quotaDefaultUnit: "points", quotaDefaultLimit: 15, worktreeQuarantineDays: 3 });
    const s = readAppSettings();
    expect(s.quotaDefaultUnit).toBe("points");
    expect(s.quotaDefaultLimit).toBe(15);
    expect(s.worktreeQuarantineDays).toBe(3);
  });

  test("first-run seen timestamp reads and writes", () => {
    expect(getAppSettings().firstRunDoneAt).toBeNull();
    const at = "2026-10-15T09:00:00.000Z";
    expect(updateAppSettings({ firstRunDoneAt: at }).firstRunDoneAt).toBe(at);
    expect(getAppSettings().firstRunDoneAt).toBe(at);
  });
});

describe("resolution chain — setting ?? env ?? default", () => {
  test("default: neither set → undefined (caller default)", () => {
    expect(resolveClaudeModel()).toBeUndefined();
    expect(resolveAiProvider()).toBeUndefined();
  });

  test("env fallback: env set, no setting → env value", () => {
    process.env.CLAUDE_MODEL = "env-model";
    process.env.AI_PROVIDER = "openai";
    expect(resolveClaudeModel()).toBe("env-model");
    expect(resolveAiProvider()).toBe("openai");
  });

  test("setting wins over env (the UI is the live control surface)", () => {
    process.env.CLAUDE_MODEL = "env-model";
    process.env.AI_PROVIDER = "openai";
    updateAppSettings({ claudeModel: "ui-model", aiProvider: "claude-code" });
    expect(resolveClaudeModel()).toBe("ui-model");
    expect(resolveAiProvider()).toBe("claude-code");
  });

  test("clearing a setting reverts to env", () => {
    process.env.CLAUDE_MODEL = "env-model";
    updateAppSettings({ claudeModel: "ui-model" });
    expect(resolveClaudeModel()).toBe("ui-model");
    updateAppSettings({ claudeModel: null });
    expect(resolveClaudeModel()).toBe("env-model");
  });

  test("max-tokens: setting is a number, env parsed, default undefined", () => {
    expect(resolveClaudeMaxTokens()).toBeUndefined();
    process.env.CLAUDE_MAX_TOKENS = "4096";
    expect(resolveClaudeMaxTokens()).toBe(4096);
    updateAppSettings({ claudeMaxTokens: 8192 });
    expect(resolveClaudeMaxTokens()).toBe(8192);
  });

  test("claudeCodeEnabled: setting boolean wins over legacy env", () => {
    expect(resolveClaudeCodeEnabled()).toBe(false);
    process.env.CLAUDE_CODE_ENABLED = "true";
    expect(resolveClaudeCodeEnabled()).toBe(true);
    updateAppSettings({ claudeCodeEnabled: false });
    expect(resolveClaudeCodeEnabled()).toBe(false); // UI disable beats env=true
  });

  test("codex approval mode: invalid setting is ignored, valid wins", () => {
    process.env.CODEX_APPROVAL_MODE = "auto";
    expect(resolveCodexApprovalMode()).toBe("auto");
    updateAppSettings({ codexApprovalMode: "full-access" });
    expect(resolveCodexApprovalMode()).toBe("full-access");
  });

  test("effort setting surfaces as the override (null when unset)", () => {
    expect(settingClaudeEffort()).toBeNull();
    updateAppSettings({ claudeEffort: "medium" });
    expect(settingClaudeEffort()).toBe("medium");
  });
});

describe("la scelta del provider di default sopravvive a recomputeDefault", () => {
  // Il guasto: `PUT /api/providers/default` chiamava solo `setDefaultProvider`,
  // che assegna il `_defaultName` del PROCESSO. Senza riga in
  // `app_settings.ai_provider`, `resolveAiProvider()` torna undefined e
  // `recomputeDefault()` — che gira al boot E a ogni connect/disconnect —
  // considera il campo libero e ripesca "il migliore disponibile": la scelta si
  // perdeva al riavvio, e in sessione bastava un provider che andasse giu' e
  // tornasse per sovrascriverla.
  //
  // Questo test copre il pezzo che rende la persistenza EFFICACE: la riga
  // scritta deve alimentare `resolveAiProvider`, che e' l'unico ramo per cui
  // `recomputeDefault` tiene una scelta esplicita.
  test("scritta nelle settings, `resolveAiProvider` la riporta senza env", () => {
    expect(resolveAiProvider()).toBeUndefined();
    updateAppSettings({ aiProvider: "codex" });
    expect(resolveAiProvider()).toBe("codex");
  });

  test("la riga vince sull'env, cioe' la scelta dalla UI e' l'ultima parola", () => {
    process.env.AI_PROVIDER = "claude";
    updateAppSettings({ aiProvider: "claude-code" });
    expect(resolveAiProvider()).toBe("claude-code");
  });

  test("azzerata, si torna a cedere all'env", () => {
    process.env.AI_PROVIDER = "claude";
    updateAppSettings({ aiProvider: "claude-code" });
    updateAppSettings({ aiProvider: null });
    expect(resolveAiProvider()).toBe("claude");
  });
});

describe("resolveAgentRuntime — con quale meccanica gira un agente", () => {
  // Perché questi test esistono: l'interruttore decide se una sessione costa
  // ~200 MB (una CLI per sessione) o meno di uno (una sessione dentro un demone
  // condiviso). Sbagliare il ripiego non è un dettaglio di stile — è mandare
  // agenti su un runtime che nessuno ha chiesto.
  //
  // I DUE RIPIEGHI SONO OPPOSTI ED È VOLUTO: chi non ha scelto prende il
  // gradino buono, chi ha scritto un refuso torna al sistema storico (`cli`).
  // I due test qui sotto sono la coppia che tiene ferma la differenza.
  //
  // Il gradino buono si legge da `DEFAULT_AGENT_RUNTIME` invece che da una
  // stringa a mano, ed è una lezione di stamattina: questo test è nato dicendo
  // `cli`, è passato a `jcode`, e ora è `topics`. Ogni volta la costante era
  // già stata cambiata e il test no — cioè il test falliva per essere vecchio,
  // non per aver trovato qualcosa. Quello che deve restare fermo è la REGOLA
  // («chi non sceglie prende il default»), non quale sia il default oggi.
  test("mai toccato → il default: chi non ha scelto non sta chiedendo il sistema vecchio", () => {
    expect(resolveAgentRuntime()).toBe(DEFAULT_AGENT_RUNTIME);
    // E il default non è mai `cli`: quello è il RIPIEGO, un'altra cosa.
    expect(DEFAULT_AGENT_RUNTIME).not.toBe("cli");
  });

  test("scritto `cli` a mano, resta `cli`: è una scelta, non un'assenza di scelta", () => {
    updateAppSettings({ agentRuntime: "cli" });
    expect(resolveAgentRuntime()).toBe("cli");
  });

  test("scritto nelle settings, vale", () => {
    updateAppSettings({ agentRuntime: "jcode" });
    expect(resolveAgentRuntime()).toBe("jcode");
  });

  // L'env serve a misurare le due meccaniche una contro l'altra, e ora la prova
  // che conta è l'altro verso: col default su `jcode`, `TOPICS_AGENT_RUNTIME`
  // deve saper riportare un bench sulla CLI vera senza toccare il DB.
  test("l'env porta la scelta su una macchina senza aprire la UI", () => {
    process.env.TOPICS_AGENT_RUNTIME = "cli";
    expect(resolveAgentRuntime()).toBe("cli");
  });

  test("l'impostazione VINCE sull'env: chi ha scelto in Impostazioni ha scelto dopo", () => {
    process.env.TOPICS_AGENT_RUNTIME = "cli";
    updateAppSettings({ agentRuntime: "jcode" });
    expect(resolveAgentRuntime()).toBe("jcode");
  });

  test("azzerata, si torna a cedere all'env", () => {
    process.env.TOPICS_AGENT_RUNTIME = "cli";
    updateAppSettings({ agentRuntime: "jcode" });
    updateAppSettings({ agentRuntime: null });
    expect(resolveAgentRuntime()).toBe("cli");
  });

  // Il verso in cui è giusto sbagliare, e ora è l'unico posto in cui `cli` è un
  // RIPIEGO invece che una scelta. Vale a maggior ragione col default invertito:
  // dietro un refuso c'è una volontà che non si riesce a leggere, e a una
  // volontà illeggibile non si risponde alzando la posta.
  test("un valore fuori scala cade su `cli`, non su `jcode`", () => {
    updateAppSettings({ agentRuntime: "jcodee" });
    expect(resolveAgentRuntime()).toBe("cli");
    updateAppSettings({ agentRuntime: null });
    process.env.TOPICS_AGENT_RUNTIME = "demone";
    expect(resolveAgentRuntime()).toBe("cli");
  });

  // Una stringa vuota non è un refuso: è una colonna azzerata male, una env
  // esportata a vuoto (`TOPICS_AGENT_RUNTIME=`). Nessuno ha espresso niente,
  // quindi vale la delega e non il ripiego.
  test("stringa vuota o soli spazi = nessuno ha scelto, non un refuso", () => {
    updateAppSettings({ agentRuntime: "   " });
    expect(resolveAgentRuntime()).toBe(DEFAULT_AGENT_RUNTIME);
    updateAppSettings({ agentRuntime: null });
    process.env.TOPICS_AGENT_RUNTIME = "";
    expect(resolveAgentRuntime()).toBe(DEFAULT_AGENT_RUNTIME);
  });

  test("spazi e maiuscole non contano: è una riga scritta a mano, non un token", () => {
    updateAppSettings({ agentRuntime: "  CLI " });
    expect(resolveAgentRuntime()).toBe("cli");
  });
});

describe("worktree settings (worktree-standard T1)", () => {
  test("untouched: every resolver answers its default", () => {
    expect(resolveWorktreeRootSetting()).toBeNull();
    expect(resolveWorktreeMaxPerProject()).toBe(20);
    expect(resolveWorktreeDiskFloorGb()).toBe(12);
    expect(resolveCargoTargetMode()).toBe("shared");
    expect(resolveGcForeign()).toBe("merged");
    expect(resolveWorktreeAbandonDays()).toBe(7);
  });

  test("a stored value round-trips through the real migration", () => {
    const s = updateAppSettings({
      worktreeRoot: "/data/wt", worktreeMaxPerProject: 5, worktreeDiskFloorGb: 30,
      cargoTargetMode: "per-worktree", gcForeign: "merged", worktreeAbandonDays: 14,
    });
    expect(s.worktreeRoot).toBe("/data/wt");
    expect(resolveWorktreeRootSetting()).toBe("/data/wt");
    expect(resolveWorktreeMaxPerProject()).toBe(5);
    expect(resolveWorktreeDiskFloorGb()).toBe(30);
    expect(resolveCargoTargetMode()).toBe("per-worktree");
    expect(resolveGcForeign()).toBe("merged");
    expect(resolveWorktreeAbandonDays()).toBe(14);
  });

  test("the cleanup only lists until somebody says `remove`; the env counts while the setting is empty", () => {
    expect(resolveWorktreeGcMode(undefined, {})).toBe("saved");
    expect(resolveWorktreeGcMode(undefined, { TOPICS_WORKTREE_GC_MODE: "remove" })).toBe("remove");
    updateAppSettings({ worktreeGcMode: "remove" });
    expect(resolveWorktreeGcMode(undefined, {})).toBe("remove");
    updateAppSettings({ worktreeGcMode: "junk" });
    expect(resolveWorktreeGcMode(undefined, { TOPICS_WORKTREE_GC_MODE: "remove" })).toBe("list");
  });

  test("settings that cannot be read are not «never set»: the env cannot turn the removal on", () => {
    updateAppSettings({ worktreeGcMode: "list" });
    getDatabase().run("ALTER TABLE app_settings RENAME TO app_settings_away");
    try {
      expect(resolveWorktreeGcMode(undefined, { TOPICS_WORKTREE_GC_MODE: "remove" })).toBe("list");
    } finally {
      getDatabase().run("ALTER TABLE app_settings_away RENAME TO app_settings");
    }
  });

  test("a root written by hand that is relative, empty or in /tmp is ignored", () => {
    for (const bad of ["relative/dir", "   ", "/tmp/wt", "/private/tmp/x"]) {
      updateAppSettings({ worktreeRoot: bad });
      expect(resolveWorktreeRootSetting()).toBeNull();
    }
  });

  test("out-of-range dials are brought back inside; junk enums fall to the safe default", () => {
    updateAppSettings({ worktreeMaxPerProject: 9999, worktreeDiskFloorGb: 0, cargoTargetMode: "weird", gcForeign: "all" });
    expect(resolveWorktreeMaxPerProject()).toBe(200);
    expect(resolveWorktreeDiskFloorGb()).toBe(1);
    expect(resolveCargoTargetMode()).toBe("shared");
    expect(resolveGcForeign()).toBe("merged");
  });

  test("abandon days: setting, then the old env knob, then 7", () => {
    expect(resolveWorktreeAbandonDays(getAppSettings(), { TOPICS_WORKTREE_ABANDON_DAYS: "3" })).toBe(3);
    updateAppSettings({ worktreeAbandonDays: 10 });
    expect(resolveWorktreeAbandonDays(getAppSettings(), { TOPICS_WORKTREE_ABANDON_DAYS: "3" })).toBe(10);
  });
});

describe("resolveTaskSubagentModel — rule zero for a sub-agent spawned inside a board task", () => {
  test("never touched is null: the profile decides, unchanged", () => {
    updateAppSettings({ taskSubagentModel: null });
    expect(resolveTaskSubagentModel()).toBeNull();
  });

  test("a stored model round-trips through the real migration", () => {
    updateAppSettings({ taskSubagentModel: "opus" });
    expect(resolveTaskSubagentModel()).toBe("opus");
  });

  test("a value SUBAGENT_MODELS does not know is never written by the route, but a stale row still falls to null", () => {
    updateAppSettings({ taskSubagentModel: null });
    const s = getAppSettings();
    expect(resolveTaskSubagentModel({ ...s, taskSubagentModel: "claude-4-legacy" })).toBeNull();
  });
});
