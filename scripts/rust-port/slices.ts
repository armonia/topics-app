/**
 * The order of the Rust port, as data: which routers and which modules each
 * slice takes. `map.ts` fails when a router of `API_ROUTER_ORDER` is in no slice
 * or in two. Why the order is this one: `openspec/changes/server-on-rust/tasks.md`.
 */
export interface Slice {
  id: string;
  title: string;
  routers: string[];
  /** Modules the slice owns beyond its routers' files (path prefixes). */
  modules: string[];
}

export const SLICES: Slice[] = [
  {
    id: "S1",
    title: "Front door in Rust: listener, HTTP and WebSocket proxy, app bundle",
    routers: [],
    modules: ["server/routes/front-door.ts", "server/routes/static-files.ts", "server/static-assets.ts", "server/spa-fallback.ts", "server/boot/listen.ts", "server/boot/front.ts", "server/lib/compress-json.ts"],
  },
  {
    id: "S2",
    title: "Access gate in Rust: host, origin, identity, guest scope",
    routers: [],
    modules: ["server/routes/access-gate.ts", "server/lib/auth-gate.ts", "server/lib/device-auth.ts", "server/lib/identity.ts", "server/lib/grants", "server/lib/node-scope.ts", "server/lib/screen-scope.ts", "server/lib/tunnel.ts"],
  },
  {
    id: "S3",
    title: "Files and git",
    routers: ["filesRouter", "branchesRouter", "openRouter", "readableViewRouter", "mediaRouter", "diskSpaceRouter"],
    modules: [],
  },
  {
    id: "S4",
    title: "App WebSocket hub",
    routers: [],
    modules: ["server/routes/ws-open.ts", "server/routes/ws-message.ts", "server/routes/ws-close.ts", "server/lib/ws-", "server/presence.ts", "server/ws-capabilities.ts", "shared/ws-outbound.ts", "shared/ws-handshake.ts", "shared/chat-ws-inbound.ts"],
  },
  {
    id: "S5",
    title: "Terminals",
    routers: ["terminalRouter", "liveTerminalsRouter", "externalSessionsRouter", "sessionEnvironmentRouter"],
    modules: [],
  },
  {
    id: "S6",
    title: "Person and settings (tables of their own)",
    routers: ["uiStateRouter", "appSettingsRouter", "notificationsRouter", "pushRouter", "profileRouter", "peopleRouter", "accountRouter", "licenseRouter", "billingRouter", "authRouter", "calendarRouter", "connectionsRouter", "clientTraceRouter", "tabsRouter", "viewsRouter", "e2eRouter"],
    modules: [],
  },
  {
    id: "S7",
    title: "Machine, usage and dashboards",
    routers: ["statusRouter", "systemHealthRouter", "dashboardRouter", "usageRouter", "activityRouter", "needsYouRouter", "digestRouter", "heavySlotRouter", "processesRouter", "topicsCheckRouter", "hubRouter", "mailRulesRouter"],
    modules: [],
  },
  {
    id: "S8",
    title: "Agent configuration, context, memory, MCP, voice",
    routers: ["agentChannelsRouter", "agentConfigRouter", "agentPermissionsRouter", "agentsRouter", "memoryRouter", "memoryStoresRouter", "mcpRouter", "contextRouter", "contextPreviewRouter", "providersRouter", "reasoningTranslationRouter", "harnessStartupRouter", "toolSourcesRouter", "voiceRouter", "claudeHooksRouter"],
    modules: [],
  },
  {
    id: "S9",
    title: "Projects, worktrees and nodes",
    routers: ["projectsRouter", "projectLinksRouter", "worktreesRouter", "machineWorktreesRouter", "machinesRouter", "nodePrimaryRouter", "nodeWorktreesRouter", "nodesRouter", "checkpointsRouter"],
    modules: [],
  },
  {
    id: "S10",
    title: "Browser pane",
    routers: ["browserRouter"],
    modules: ["server/browser-"],
  },
  {
    id: "S11",
    title: "Chats, messages and model providers",
    routers: ["topicsRouter", "orchestratorSessionsRouter", "goalsRouter"],
    modules: ["server/providers/"],
  },
  {
    id: "S12",
    title: "Board, dispatcher, scheduled work, migrations: Bun leaves",
    routers: ["tasksRouter", "planRouter", "scheduledJobsRouter", "cronRouter"],
    modules: ["server/db", "server/boot/", "server/services/task", "server/schedule/", "server.ts"],
  },
];
