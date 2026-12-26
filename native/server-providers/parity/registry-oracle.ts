/**
 * Runs one registry scenario on Bun's code, in a process of its own: the
 * provider modules and what the boot reads off the machine are replaced, and
 * `mock.module` would otherwise reach the other parity files.
 *
 * stdin: `{ world, steps }`; stdout (last line): the answers of the steps.
 */
import { mock } from "bun:test";

type Json = Record<string, any>;
const input = JSON.parse(await Bun.stdin.text()) as { world: Json; steps: Json[] };
const world: Json = { ...input.world };
const built: unknown[] = [];
const list = (key: string): string[] => world[key] ?? [];

class Fake {
  stopped = false;
  name: string;
  capabilities: Set<string>;
  [key: string]: any;
  constructor(name: string, config: unknown) {
    built.push(config);
    const spec = () => (world.specs?.[name] ?? {}) as Json;
    if (spec().createError) throw new Error(spec().createError);
    this.name = name;
    this.capabilities = new Set(spec().capabilities ?? []);
    const has = (key: string) => spec()[key] !== undefined && spec()[key] !== null;
    Object.defineProperty(this, "connected", { get: () => !this.stopped && spec().connected !== false });
    if (has("diagnose")) this.diagnose = async () => {
      if (typeof spec().diagnose === "string") throw new Error(spec().diagnose);
      return { name, ...spec().diagnose };
    };
    if (has("models")) this.listModels = async () => spec().models;
    if (has("owns")) this.ownsSession = (sk: string) => spec().owns.includes(sk);
    if (has("alive")) this.isTurnProcessAlive = (sk: string) => spec().alive.includes(sk);
    if (has("pending")) this.hasPendingSend = async (sk: string) => spec().pending.includes(sk);
    if (has("defaultModel")) this.defaultModel = () => spec().defaultModel;
    if (has("effortTier")) this.effortTier = () => spec().effortTier;
    if (has("label")) this.label = spec().label;
    if (has("fastMode")) this.fastMode = () => spec().fastMode;
    if (has("contextWindows")) this.contextWindows = () => spec().contextWindows;
    if (has("modelInfo")) this.modelInfo = () => spec().modelInfo;
    if (has("subscription")) this.subscription = () => spec().subscription;
  }
  start() {}
  stop() { this.stopped = true; }
  updateConfig(config: unknown) { built.push({ updated: config }); }
  async complete() { return { content: "" }; }
}

const root = "../../../server";
const named = (name: (config: any) => string) => class extends Fake {
  constructor(config: unknown) { super(name(config), config); }
};
const replace = async (path: string, over: Json) => {
  let actual: Json = {};
  try { actual = await import(path); } catch { /* a module that cannot load here is replaced whole */ }
  mock.module(path, () => ({ ...actual, ...over }));
};

mock.module(`${root}/providers/claude`, () => ({ ClaudeProvider: named(() => "claude") }));
mock.module(`${root}/providers/claude-code`, () => ({ ClaudeCodeProvider: named(() => "claude-code") }));
mock.module(`${root}/providers/codex`, () => ({ CodexProvider: named(() => "codex") }));
mock.module(`${root}/providers/muse`, () => ({
  MuseProvider: named(() => "muse"),
  museHasStoredSession: () => world.museSession === true,
  museAuthPath: () => "auth.json",
}));
mock.module(`${root}/providers/openai`, () => ({ OpenAIProvider: named(() => "openai") }));
mock.module(`${root}/providers/openai-compatible`, () => ({ OpenAICompatibleProvider: named((c) => `direct-${c.endpoint.id}`) }));
mock.module(`${root}/providers/acp`, () => ({ AcpProvider: named((c) => c.name) }));
mock.module(`${root}/providers/claude-cloud/provider`, () => ({ ClaudeCloudProvider: named(() => "claude-cloud") }));
mock.module(`${root}/providers/native/provider`, () => ({ NativeProvider: named(() => "topics") }));
mock.module(`${root}/providers/native/auth`, () => ({ hasCredentialsAtBoot: () => world.native === true }));
mock.module(`${root}/providers/claude-cloud/keychain-boot-probe`, () => ({ cloudCredentialsPresent: () => world.cloud === true }));
await replace(`${root}/lib/provider-hold`, { isProviderHeld: (name: string) => list("held").includes(name) });
await replace(`${root}/lib/claude-bin`, { resolveClaudeBin: () => (list("bins").includes("claude") ? "claude" : null) });
await replace(`${root}/lib/codex-bin`, { resolveCodexBin: () => (list("bins").includes("codex") ? "codex" : null) });
await replace(`${root}/lib/muse-bin`, { resolveMuseBin: () => (list("bins").includes("muse") ? "muse" : null) });
await replace(`${root}/services/api-provider-credentials`, { readApiProviderKey: (p: string) => world.keys?.[p] ?? null });
await replace(`${root}/services/app-settings`, {
  getAppSettings: () => ({}),
  resolveAiProvider: () => world.aiProvider ?? undefined,
  resolveAgentRuntime: () => world.runtime ?? "cli",
  resolveClaudeCodeEnabled: () => world.claudeCodeEnabled === true,
  resolveClaudeModel: () => world.claudeModel,
  resolveClaudeCodeModel: () => world.claudeCodeModel,
  resolveClaudeCodePermissionMode: () => "bypassPermissions",
  resolveCodexModel: () => world.codexModel,
  resolveCodexApprovalMode: () => "full-access",
  resolveMuseModel: () => world.museModel,
  resolveMuseApprovalMode: () => "auto",
});
await replace(`${root}/providers/acp/agents`, {
  KNOWN_ACP_AGENTS: [],
  parseAcpAgentsEnv: () => ({ agents: (world.acp?.declared ?? []).map((name: string) => ({ name })), skipped: world.acp?.skipped ?? 0 }),
  mergeAcpAgents: () => world.acp?.merged ?? [],
});
await replace(`${root}/services/direct-endpoint-store`, {
  listDirectEndpoints: () => list("endpoints").map((id) => ({ id })),
  readEndpointSecret: () => undefined,
});
(Bun as any).which = (command: string) => (list("path").includes(command) ? command : null);

const registry = await import(`${root}/providers/index`);
const { getSnapshotManager } = await import(`${root}/providers/snapshot-manager`);
const { createTopicProviderResolver } = await import(`${root}/providers/topic-provider-resolver`);
const manager = getSnapshotManager();
const resolve = createTopicProviderResolver({
  getProvider: registry.getProvider,
  getDefaultProvider: registry.getDefaultProvider,
  getSnapshot: () => manager.getSnapshot(),
});

function undated(snapshot: Json) {
  return { ...snapshot, generatedAt: "T", providers: snapshot.providers.map((p: Json) => ({ ...p, fetchedAt: "T" })) };
}

/** `initProviders` reads these from the environment itself. */
const BOOT_ENV = ["CODEX_BIN", "MUSE_BIN", "HOME", "USERPROFILE", "CLAUDE_CODE_WORKSPACE", "CODEX_WORKSPACE", "MUSE_WORKSPACE",
  "TOPICS_WORKSPACE", "TOPICS_CLAUDE_CLOUD_ACCOUNT", "ACP_WORKSPACE", "ACP_AGENTS"];

const ops: Record<string, (step: Json) => unknown> = {
  world: (s) => void Object.assign(world, s.patch),
  register: (s) => registry.registerProvider(s.config).name,
  configure: (s) => registry.configureDirectProvider(s.config).name,
  remove: (s) => registry.removeProvider(s.name),
  get: (s) => registry.getProvider(s.name).name,
  tryGet: (s) => registry.tryGetProvider(s.name)?.name ?? null,
  getDefault: () => registry.getDefaultProvider().name,
  defaultName: () => registry.getDefaultProviderName() ?? null,
  setDefault: (s) => registry.setDefaultProvider(s.name),
  recompute: () => registry.recomputeDefault(),
  list: () => registry.listProviders(),
  owner: (s) => (registry.resolveSessionOwner(s.session) as Fake | null)?.name ?? null,
  alive: (s) => registry.resolveTurnAlive(s.session),
  sweep: (s) => registry.childAliveForSweep(s.session) ?? null,
  pending: (s) => registry.sessionHasPendingSend(s.session),
  stopAll: () => registry.stopAllProviders(200),
  init: async () => {
    for (const key of BOOT_ENV) delete process.env[key];
    for (const [key, value] of Object.entries(world.env ?? {})) process.env[key] = value as string;
    built.length = 0;
    return (await registry.initProviders()).map((p: Fake) => p.name);
  },
  built: () => built,
  freeModels: () => registry.freeModelsConfigured(),
  acpAgents: () => registry.resolveAcpAgents(),
  snapshot: () => undated(manager.getSnapshot()),
  refresh: (s) => manager.refresh(s.name),
  settle: () => Bun.sleep(20),
  patch: (s) => manager.patchEntry(s.name, s.patch),
  invalidate: (s) => manager.invalidate(s.name),
  resolve: (s) => resolve(s.topic).name,
};

const out: unknown[] = [];
console.warn = () => {};
for (const step of input.steps) {
  try {
    const value = await ops[step.op]!(step);
    out.push({ ok: value === undefined ? null : JSON.parse(JSON.stringify(value)) });
  } catch (error) {
    out.push({ err: error instanceof Error ? error.message : String(error) });
  }
}
process.stdout.write(`\n${JSON.stringify(out)}\n`);
process.exit(0);
