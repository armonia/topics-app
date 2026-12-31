/**
 * A delivery of no work through the Rust task route, over the real task service
 * (`world.ts`). Only the host's answer on the branch is scripted here: its git
 * reading is tested in `server-app` (`wire/tasks_api/host/tests.rs`).
 * Skipped where the driver is not built, as in a bare checkout of a delivery.
 *
 *   cargo build --release --manifest-path native/server-tasks-api/Cargo.toml
 *   bun test ./native/server-tasks-api/not_done.test.ts
 *
 * @covers KANBAN-165
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withOwnSessionToken } from "../../server/routes/tasks-test-support";
import { DRIVER, startDriver } from "./driver";
import { makeWorld, ports, type World } from "./world";

// The first two are what agents really delivered, whole, with nothing on the branch.
const NOT_DONE = [
  "**Cosa e perché** Il tetto allo spazio dei worktree non è stato fatto: nulla è cambiato e il disco del Mac resta quasi pieno (23 GB liberi, ne servono 93).\n**Prova** Nessun codice né test: cartella di lavoro pulita e senza commit; `df -h` segna 23 GB liberi. Barra: test NON FATTO, disco sopra il 10% ROSSO, seconda misura a 24 ore NON MISURATA.\n**Come verificarlo tu** Non serve: non c'è niente da provare.\n**Rischio e come si annulla** Nessun cambiamento da annullare; il rischio è che il disco continui a riempirsi.\n**Decisione** Consiglio di rimettere la card in coda: il lavoro è ancora tutto da fare.", // allow-italian: a real delivery
  "**Cosa e perché** Il lavoro per far consumare meno lo strumento di lettura non è stato fatto: non è cambiato niente, e la card va rimessa in coda.\n**Prova** Nessuna modifica e nessun commit nella copia di lavoro. Confronto delle quattro letture: NON MISURATO. Consumo sotto il 2% di un core: NON MISURATO.\n**Come verificarlo tu** Non serve.\n**Rischio e come si annulla** Nessun rischio: non c'è niente da annullare.\n**Decisione** Rimetterla in coda (consigliata): il consumo da ridurre è ancora lì.", // allow-italian: a real delivery
  "**Cosa e perché** The limit was not done: nothing has changed.\n**Decisione** back to the queue.", // allow-italian: heading of the card
];
const REVIEWED = [
  "**Cosa e perché** Analisi fatta, nessun codice da cambiare.", // allow-italian: the delivery the gate reads
  "**Cosa e perché** Analisi: la migrazione non è stata fatta perché non serve.", // allow-italian: the delivery the gate reads
  "**Cosa e perché** La correzione è nell'altro repository, qui non è cambiato niente.", // allow-italian: the delivery the gate reads
  "**Cosa e perché** Il lavoro era già su main: qui nulla è cambiato.", // allow-italian: the delivery the gate reads
  "**Cosa e perché** La parte X non è stata fatta perché fuori dalla card.", // allow-italian: the delivery the gate reads
  "**Cosa e perché** Ho corretto il codice in jarvis: qui nulla è cambiato.", // allow-italian: the delivery the gate reads
  "**Cosa e perché** Il benchmark non è stato eseguito: nulla è cambiato.\n**Decisione** chiudere la card come superata.", // allow-italian: the delivery the gate reads
];

const root = mkdtempSync(join(tmpdir(), "tasks-not-done-"));
let world: World;
let driver: ReturnType<typeof startDriver>;
let leftNothing = true;

/** A card being worked on by the chat `s1`. */
function working(title: string): string {
  const { id } = world.svc.create({ projectId: "contract", text: title, createdBy: "human" });
  world.db.run("UPDATE tasks SET status = 'in_progress', assigned_topic_id = 'top-s1', dispatch_state = 'running' WHERE id = ?", [id]);
  return id;
}

/** The same chat takes the card again, as the next round does. */
function takenAgain(id: string): void {
  world.db.run("UPDATE tasks SET status = 'in_progress', assigned_topic_id = 'top-s1', dispatch_state = 'running' WHERE id = ?", [id]);
}

async function deliver(id: string, summary: string, extra: Record<string, string> = {}) {
  const path = `/api/sessions/s1/tasks/${id}`;
  const reply = await driver.request({
    method: "PATCH", path, query: [],
    headers: Object.entries(Object.fromEntries(new Headers(withOwnSessionToken(path)))),
    body: JSON.stringify({ status: "review", summary, ...extra }),
  });
  return { status: reply!.status, body: JSON.parse(reply!.body) as { code?: string } };
}

const row = (id: string) => world.db.query("SELECT status, assigned_topic_id AS topic FROM tasks WHERE id = ?").get(id) as { status: string; topic: string | null };
const thread = (id: string) => (world.db.query("SELECT content FROM task_comments WHERE task_id = ?").all(id) as { content: string }[]).map((c) => c.content).join("\n");

describe.skipIf(!existsSync(DRIVER))("a delivery of no work", () => {
  beforeAll(() => {
    world = makeWorld(root, "rust", [root]);
    world.db.run("INSERT INTO topics (id, name, session_key) VALUES ('top-s1', 'topic-one', 's1')");
    const answer = ports(world);
    driver = startDriver(world.dbPath, (name, args) => (name === "task_left_nothing" ? leftNothing : answer(name, args)));
  });

  afterAll(() => {
    driver?.stop();
    rmSync(root, { recursive: true, force: true });
  });

  test("goes back to the queue, and after the last round stops and says so", async () => {
    leftNothing = true;
    const id = working("Nothing gets done");
    for (let round = 0; round < 2; round++) {
      if (round) takenAgain(id);
      const refused = await deliver(id, NOT_DONE[0]!);
      expect([refused.status, refused.body.code]).toEqual([409, "review_work_not_done"]);
      expect(row(id)).toEqual({ status: "todo", topic: null });
    }
    takenAgain(id);
    expect((await deliver(id, NOT_DONE[0]!)).status).toBe(409);
    expect(row(id).status).toBe("backlog");
    expect(thread(id)).toContain("non riparte da sola"); // allow-italian: the note the person reads
    // What the agent wrote stays on the card, since the delivery is refused.
    expect(thread(id)).toContain(NOT_DONE[0]!.slice(0, 600));
  });

  test("a long delivery is quoted only in part", async () => {
    leftNothing = true;
    const id = working("A long account of nothing");
    await deliver(id, `${NOT_DONE[1]} ${"x".repeat(2000)} tail-marker`);
    expect(thread(id)).toContain(`${NOT_DONE[1]} xxx`);
    expect(thread(id)).toContain("x…»");
    expect(thread(id)).not.toContain("tail-marker");
  });

  test("a delivery that asks a person something reaches that person", async () => {
    leftNothing = true;
    const id = working("A question with no commit");
    expect((await deliver(id, NOT_DONE[1]!, { human_ask: "Which disk may be freed?", human_ask_class: "decision" })).status).toBe(200);
    expect(row(id).status).toBe("review");
  });

  test.each(NOT_DONE)("is recognised in the words of a real delivery: %s", async (summary) => {
    leftNothing = true;
    const id = working("Nothing gets done, in other words");
    expect((await deliver(id, summary)).body.code).toBe("review_work_not_done");
    expect(row(id).status).toBe("todo");
  });

  test.each(REVIEWED)("a legitimate delivery with no commit is reviewed as before: %s", async (summary) => {
    leftNothing = true;
    const id = working("A result with no commit");
    expect((await deliver(id, summary)).status).toBe(200);
    expect(row(id).status).toBe("review");
  });

  test("work that is on the branch is reviewed, whatever the text says", async () => {
    leftNothing = false;
    const id = working("Something was committed");
    expect((await deliver(id, NOT_DONE[0]!)).status).toBe(200);
    expect(row(id).status).toBe("review");
  });
});
