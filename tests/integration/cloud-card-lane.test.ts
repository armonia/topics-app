/**
 * A card on the «Cloud Claude» machine goes from todo to review through the real server: the boot wiring hands its
 * launch, its reads and its bundle to the sessions API (`server/boot/dispatcher.ts`), and the branch the session pushed
 * ends up in this checkout. The far end is the same fake cloud the e2e uses; no browser is involved, the picker and the
 * «su Cloud Claude» chip stay in `tests/e2e/board-cloud-card.spec.ts`.
 *
 * @covers KANBAN-76
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startFakeClaudeCloud, type FakeClaudeCloud } from "../e2e/helpers/fake-claude-cloud";
import { gitEnv } from "../setup/bun-test-preload";
import { slackMs } from "../helpers/time-slack";
import { api, boot, cleanupServers, logOf, makeServer } from "./primary-role-two-servers-support";

const CARD_TEXT = "Add the CIAO.md file with a greeting";
const SUMMARY = "Added CIAO.md with the greeting, checked with cat.";

let cloud: FakeClaudeCloud | null = null;
afterAll(async () => {
  await cleanupServers();
  await cloud?.close();
});

const git = (cwd: string, args: string[]) => {
  const r = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};

type Card = {
  task: { status: string; machineId: string | null; dispatchState: string | null; dispatchError: string | null };
  comments: Array<{ content: string }>;
};

test("a card on «Cloud Claude» runs in a cloud session and comes back to review with its branch", async () => {
  const server = makeServer("cloud-card");
  server.env = { TOPICS_E2E: "1", TOPICS_AUTOMATION_GATE: "off", TOPICS_CREDENTIALS_KEYCHAIN: "0", ANTHROPIC_BASE_URL: "" };
  const root = realpathSync(server.root);
  const origin = join(root, "origin.git");
  const checkout = join(root, "projects", "cloud-card");
  mkdirSync(join(root, "projects"), { recursive: true });
  git(root, ["init", "--bare", "-q", "-b", "main", origin]);
  git(root, ["clone", "-q", origin, checkout]);
  writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "cloud-card" }));
  git(checkout, ["add", "."]);
  git(checkout, ["commit", "-q", "-m", "base"]);
  git(checkout, ["push", "-q", "origin", "main"]);

  cloud = await startFakeClaudeCloud({ originPath: origin, file: { path: "CIAO.md", content: "hello from the cloud\n" }, summary: SUMMARY, workMs: 1500 });
  await boot(server);
  const { machine } = await api<{ machine: { id: string } }>(server, "POST", "/api/test/claude-cloud", { apiBase: cloud.baseUrl });
  // What the «where it runs» picker lists.
  const { machines } = await api<{ machines: Array<{ id: string; name: string }> }>(server, "GET", "/api/machines");
  expect(machines.find((m) => m.id === machine.id)?.name).toBe("Cloud Claude");

  const project = await api<{ id: string }>(server, "POST", "/api/projects", { name: "cloud-card", path: checkout });
  const tasks = `/api/boards/${project.id}/tasks`;
  const { id } = await api<{ id: string }>(server, "POST", tasks, { text: CARD_TEXT, status: "backlog" });
  await api(server, "PATCH", `${tasks}/${id}`, { machineId: machine.id });
  const read = () => api<Card>(server, "GET", `${tasks}/${id}`);
  expect((await read()).task.machineId).toBe(machine.id);

  await api(server, "PATCH", `/api/boards/${project.id}/settings`, { autoDispatch: true, dispatchUseWorktree: false });
  await api(server, "PATCH", `${tasks}/${id}`, { status: "todo" });

  const until = async (ok: (card: Card) => boolean, what: string) => {
    const deadline = Date.now() + slackMs(60_000);
    for (;;) {
      const card = await read();
      if (ok(card)) return card;
      if (Date.now() > deadline) throw new Error(`${what}: ${JSON.stringify(card.task)}\n${logOf(server)}`);
      await Bun.sleep(100);
    }
  };
  await until(() => cloud!.sessions.length > 0, "the dispatcher opened no cloud session");
  expect(cloud.sessions).toHaveLength(1);
  const session = cloud.sessions[0]!;
  expect(session.branch).toMatch(new RegExp(`^claude/card-${id.slice(0, 8)}-`));
  expect(session.prompt).toContain(CARD_TEXT);
  await until((c) => c.task.dispatchState === "working", "the card never showed as working");

  const done = await until((c) => c.task.status === "review", "the card never came back to review");
  const delivery = done.comments.find((c) => c.content.includes(`https://claude.ai/code/${session.id}`));
  expect(delivery?.content).toContain(SUMMARY);
  // The real proof: the session's branch is in THIS checkout, with the file it wrote.
  const planted = Bun.spawnSync(["git", "show", `${session.branch}:CIAO.md`], { cwd: checkout, env: gitEnv() });
  expect(planted.stdout.toString(), planted.stderr.toString()).toBe("hello from the cloud\n");
}, slackMs(150_000));
