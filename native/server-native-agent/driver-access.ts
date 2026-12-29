// Bun side of the access/MCP parity driver: the same ops as
// `src/bin/driver_access.rs`, answered by the server's own modules.
if (process.env.DRIVER_DARWIN === "1") Object.defineProperty(process, "platform", { value: "darwin" });
console.log = console.warn = console.error = (...a: unknown[]) => { process.stderr.write(a.join(" ") + "\n"); };

const P = "../../server/providers/native";
const auth = await import(`${P}/auth`);
const baseUrl = await import(`${P}/base-url`);
const ua = await import(`${P}/cli-user-agent`);
const login = await import(`${P}/login-source`);
const catalog = await import(`${P}/model-catalog`);
const usage = await import(`${P}/usage-window`);
const client = await import(`${P}/mcp-client`);
const fleet = await import(`${P}/mcp-fleet`);
const oauth = await import(`${P}/mcp-oauth`);
const holds = await import("../../server/lib/provider-hold");
const inheritance = await import("../../server/providers/mcp-inheritance");

const connections = new Map<string, any>();
let signing: Promise<boolean> | null = null;

const token = async (p: Promise<string | null>) => {
  try { return { token: (await p) || null }; } catch (e) { return { error: (e as Error).message }; }
};

const ops: Record<string, (a: any) => unknown> = {
  tokenUrl: (a) => auth.tokenUrlFromEnv(a.raw ?? undefined),
  read: () => auth.readCredentials(),
  getToken: () => token(auth.getAccessToken()),
  getTokens: (a) => Promise.all(Array.from({ length: a.n }, () => token(auth.getAccessToken()))),
  recover: (a) => token(auth.recoverAfter401(a.stale)),
  switch: (a) => token(auth.switchAccountAfterExhaustion(a.stale, a.untilMs ?? null)),
  write: (a) => { try { auth.writeCredentials(a.path, a.creds); return { ok: true }; } catch { return { ok: false }; } },
  unsaved: () => auth.unsavedCredentialsError()?.split(": ")[0] ?? null,
  has: () => auth.hasCredentials(),
  hasAtBoot: () => auth.hasCredentialsAtBoot(),
  loginSource: () => login.claudeLoginSource(),
  baseUrl: () => baseUrl.anthropicBaseUrl(),
  messagesUrl: () => baseUrl.anthropicMessagesUrl(),
  cwdHeader: (a) => baseUrl.workingDirectoryHeader(a.workspace),
  engineFree: () => baseUrl.engineHasFreeAccount(),
  holdUntil: (a) => baseUrl.engineHoldUntil(a.since),
  gaveUp: (a) => baseUrl.engineJustGaveUp(a.since, a.answeredAt),
  userAgent: (a) => { ua._resetClaudeCliUserAgent(); return ua.claudeCliUserAgent(a.dir); },
  pickVersion: (a) => ua.pickCliVersion(a.installed),
  parseUsage: (a) => usage.parseUsage(a.json),
  holdFromUsage: (a) => usage.holdFromUsage(usage.parseUsage(a.json), a.now),
  fetchUsage: (a) => usage.fetchUsage(a.token),
  saturation: (a) => usage.saturationHold(a.token),
  releaseFreed: (a) => usage.releaseHoldIfFreed(a.token),
  releaseEngine: () => usage.releaseHoldIfEngineFree(baseUrl.engineHasFreeAccount),
  observe: async (a) => { usage.observePlanUsage(usage.parseUsage(a.json)); await Bun.sleep(300); return null; },
  hold: () => {
    const h = holds.providerHold();
    return h ? { window: h.window, untilMs: h.untilMs, reason: h.reason } : null;
  },
  modelsFromBody: (a) => catalog.modelsFromBody(a.body),
  merge: (a) => catalog.mergeCatalog(a.fixed, a.live),
  catalog: (a) => catalog.nativeCatalog(a.live),
  declared: (a) => catalog.declaredWindows(a.models, a.rows),
  served: (a) => catalog.servedModelId(a.requested, catalog.nativeCatalog(a.live), a.live),
  newest: (a) => catalog.newestClaudeId(a.family),
  liveModels: () => catalog.liveModels(),
  flatten: (a) => client.flattenContent(a.result),
  connect: async (a) => {
    try {
      const conn = await client.connectMcpServer(a.name, a.def);
      connections.set(a.name, conn);
      const tools = (await conn.listTools()).map((t: any) => t.name);
      return { transport: conn.transport, listChanged: conn.listChanged, tools, prompts: (await conn.listPrompts()).map((p: any) => p.name) };
    } catch (e) { return { error: (e as Error).message }; }
  },
  call: async (a) => {
    const conn = connections.get(a.name);
    if (!conn) return null;
    try { return await conn.callTool(a.tool, a.args ?? {}); } catch (e) { return { error: (e as Error).message }; }
  },
  toolName: (a) => fleet.mcpToolName(a.server, a.tool),
  resolve: () => inheritance.resolveInheritedMcp(),
  remount: async () => { await fleet.remountMcpFleet(); return null; },
  specs: () => fleet.mcpToolSpecs(),
  status: () => fleet.mcpFleetStatus(),
  execute: async (a) => {
    const said: string[] = [];
    const r = await fleet.executeMcpTool(a.tool, a.input ?? {}, (text: string) => said.push(text));
    // The label is the caller's in Rust: the tool's name.
    return { content: r.content, isError: Boolean(r.isError), said, ...(r.images ? { images: r.images.map(({ label: _, ...img }: any) => img) } : {}) };
  },
  closeFleet: () => { fleet.closeMcpFleet(); for (const c of connections.values()) c.close(); return null; },
  wwwAuth: (a) => oauth.parseWwwAuthenticate(a.header),
  metadataUrls: (a) => { try { return oauth.authorizationServerMetadataUrls(a.issuer); } catch { return "error"; } },
  resolved: () => null,
  oauthStart: async (a) => {
    try {
      const start = await oauth.startMcpAuthorization(a.server);
      signing = start.completion;
      return { url: start.authorizeUrl };
    } catch (e) { return { error: (e as Error).message }; }
  },
  oauthWait: () => signing,
  header: (a) => oauth.authorizationHeader(a.server, { forceRefresh: a.force === true }),
};

for await (const line of console) {
  const { op, args } = JSON.parse(line);
  let out: unknown;
  try { out = await ops[op]!(args ?? {}); } catch (e) { out = { threw: (e as Error).message }; }
  process.stdout.write(JSON.stringify({ out: out ?? null }) + "\n");
}
fleet.closeMcpFleet();
process.exit(0);
export {};
