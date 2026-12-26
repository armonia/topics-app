/**
 * The kickoff asks the agent to answer feedback tags: `get_task` has to print
 * each tag next to the comment it stands for, or nothing can be matched.
 *
 * The thread comes out of the real service over an in-memory database, so the
 * kickoff and the two readers see the same rows.
 *
 * @covers KANBAN-FEEDBACK-TAG-01
 */
import { describe, test, expect } from "bun:test";
import { callGetGlobalTask, callGetTask } from "./board-tools";
import { collectFeedback } from "../services/delivery-feedback";
import { createTaskService } from "../services/tasks";
import { freshDb, PID } from "../services/tasks-test-db";
import { createKickoff } from "../services/task-dispatcher-kickoff";
import type { DispatcherCtx } from "../services/task-dispatcher-context";

const ARGS = { baseUrl: "http://x", sessionKey: "s" };
const TRIAGE_LINE = "Smistamento 10/12: aspetta il land di 4d177499 (same files), then start this one"; // allow-italian: the machine note as it is written
const DISCORD_LINE = "Thread Discord «Fix the header»: https://discord.com/channels/100000000000000001/100000000000000002";

function card(comments: Array<{ author: string; content: string; kind?: "service"; origin?: "api" | "interface" }>) {
  const db = freshDb();
  db.run(
    "INSERT INTO tasks (id, project_id, text, description, status, created_at, updated_at) VALUES ('t1', ?, 'Card title', '', 'todo', 'x', 'x')",
    [PID],
  );
  let tick = 0;
  const svc = createTaskService(db, { now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString() });
  for (const c of comments) svc.addComment({ taskId: "t1", ...c });
  const got = svc.get("t1")!;
  const kickoff = createKickoff({ core: { deps: { svc } } } as unknown as DispatcherCtx).buildKickoff(got.task);
  const asked = /Tags to answer: ([^.]+)\./.exec(kickoff)?.[1].split(" ") ?? [];
  const fetchImpl = (async () => new Response(JSON.stringify(got), { status: 200 })) as unknown as typeof fetch;
  return { asked, fetchImpl, db };
}

for (const [name, call] of [["get_task", callGetTask], ["get_global_task", callGetGlobalTask]] as const) {
  describe(name, () => {
    test("prints every tag the kickoff asks for next to its comment", async () => {
      const said = ["The header overlaps the sidebar", "Also keep the old spacing"];
      const { asked, fetchImpl } = card([
        { author: "user", content: said[0] },
        { author: "system", kind: "service", content: "Worktree ready for this card" },
        { author: "guest:device-1", content: said[1] },
      ]);
      expect(asked).toHaveLength(said.length);
      const lines = (await call(ARGS, { task_id: "t1" }, fetchImpl)).split("\n");
      asked.forEach((tag, i) => expect(lines.find((l) => l.includes(said[i]))).toStartWith(`  [${tag}] `));
      expect(lines.filter((l) => /\[f:\w+\]/.test(l))).toHaveLength(asked.length);
    });
  });
}

describe("a machine line signed as the person", () => {
  test("the bare Discord thread link gets no tag", async () => {
    const { asked, fetchImpl } = card([{ author: "user", content: DISCORD_LINE }]);
    expect(asked).toEqual([]);
    expect(await callGetTask(ARGS, { task_id: "t1" }, fetchImpl)).not.toContain("[f:");
  });

  test("a person's words around a Discord link are still feedback", async () => {
    const { asked } = card([{ author: "user", content: `${DISCORD_LINE} - read the last message there and apply it` }]);
    expect(asked).toHaveLength(1);
  });

  test("a triage note posted through the API gets no tag, at kickoff, reader and gate", async () => {
    const { asked, fetchImpl, db } = card([{ author: "user", content: TRIAGE_LINE, origin: "api" }]);
    expect(asked).toEqual([]);
    expect(await callGetTask(ARGS, { task_id: "t1" }, fetchImpl)).not.toContain("[f:");
    expect(collectFeedback(db, "t1")).toEqual([]);
  });

  test("the person keeps their words, through the API or typed in the app", async () => {
    const { asked, fetchImpl, db } = card([
      { author: "user", content: "The header still overlaps the sidebar", origin: "api" },
      { author: "user", content: TRIAGE_LINE, origin: "interface" },
    ]);
    expect(asked).toHaveLength(2);
    expect((await callGetTask(ARGS, { task_id: "t1" }, fetchImpl)).match(/\[f:/g)).toHaveLength(2);
    expect(collectFeedback(db, "t1")).toHaveLength(2);
  });
});
