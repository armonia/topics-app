/**
 * The password channel of a run: who may ask on it, what the field is told,
 * and what is left when it closes. The route and the real processes are in
 * `routes/command-runs-password.test.ts`.
 *
 * @covers CHAT-RUN-06
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { dirname } from "path";
import { openAskpass, sudoOfRun, type AskpassProbe, type PsRow } from "./command-askpass";
import type { PasswordPrompt } from "../../shared/command-runs";

const table = (rows: PsRow[]): AskpassProbe => ({ table: async () => rows, args: async (pid) => `sudo id #${pid}` });
const ROWS: PsRow[] = [
  { pid: 10, ppid: 1, uid: 501, comm: "sh" },
  { pid: 11, ppid: 10, uid: 501, comm: "sh" },
  { pid: 12, ppid: 11, uid: 0, comm: "sudo" },
  { pid: 13, ppid: 11, uid: 501, comm: "sudo" },
  { pid: 14, ppid: 11, uid: 501, comm: "python3" },
  { pid: 20, ppid: 1, uid: 0, comm: "sudo" },
];

describe("who may make the field appear", () => {
  test("a root sudo descending from the run's leader, and nothing else", async () => {
    expect(await sudoOfRun(12, 10, table(ROWS), false)).toBe("sudo id #12");
    // A script that borrowed the name runs as the user.
    expect(await sudoOfRun(13, 10, table(ROWS), false)).toBeNull();
    expect(await sudoOfRun(14, 10, table(ROWS), false)).toBeNull();
    // A sudo of somebody else's: not of this run.
    expect(await sudoOfRun(20, 10, table(ROWS), false)).toBeNull();
    expect(await sudoOfRun(99, 10, table(ROWS), false)).toBeNull();
  });
});

describe("the channel", () => {
  const rows: PsRow[] = [
    { pid: process.pid, ppid: 1, uid: 501, comm: "sh" },
    { pid: 4242, ppid: process.pid, uid: 0, comm: "sudo" },
  ];
  function open() {
    const frames: Array<PasswordPrompt | null> = [];
    const askpass = openAskpass({ leader: () => process.pid, onChange: (p) => frames.push(p), probe: table(rows) })!;
    const helper = askpass.env({}).SUDO_ASKPASS!;
    const code = readFileSync(helper, "utf8").match(/'%s %s' ([0-9a-f]+) /)![1]!;
    const ask = (given = code, pid = 4242) => fetch("http://askpass/", { unix: `${dirname(helper)}/s`, method: "POST", body: `${given} ${pid}` } as RequestInit);
    return { askpass, frames, helper, ask };
  }
  const until = async (ok: () => boolean) => { const end = Date.now() + 5000; while (!ok() && Date.now() < end) await Bun.sleep(20); };

  test("the question is shown, the password goes to the caller alone, a second question means wrong", async () => {
    const { askpass, frames, ask } = open();
    const first = ask();
    await until(() => !!askpass.prompt());
    const prompt = askpass.prompt()!;
    expect(prompt).toMatchObject({ attempt: 1, phase: "asking", command: "sudo id #4242" });
    expect(askpass.answer("another", "x")).toBe(false);
    expect(askpass.answer(prompt.id, "wrong one")).toBe(true);
    expect(await (await first).text()).toBe("wrong one\n");
    // Sent once: the same question takes no second answer.
    expect(askpass.answer(prompt.id, "again")).toBe(false);
    const second = ask();
    await until(() => askpass.prompt()?.attempt === 2);
    expect(askpass.prompt()!.phase).toBe("asking");
    expect(JSON.stringify(frames)).not.toContain("wrong one");
    askpass.close();
    expect((await second).status).toBe(403);
    expect(askpass.prompt()).toBeNull();
    expect(frames.at(-1)).toBeNull();
  });

  test("a wrong code or a process that is not the run's sudo gets nothing and shows nothing", async () => {
    const { askpass, frames, ask } = open();
    expect((await ask("0".repeat(48))).status).toBe(403);
    expect((await ask(undefined, process.pid)).status).toBe(403);
    expect(frames).toEqual([]);
    askpass.close();
  });

  test("the channel is the server user's alone and leaves nothing behind", () => {
    const { askpass, helper } = open();
    expect(Bun.spawnSync(["ls", "-ld", dirname(helper)]).stdout.toString().startsWith("drwx------")).toBe(true);
    expect(readFileSync(helper, "utf8")).toContain("-q -s -f --unix-socket");
    askpass.close();
    expect(existsSync(dirname(helper))).toBe(false);
  });

  test("a machine with no curl has no channel", () => {
    expect(openAskpass({ leader: () => null, onChange: () => {}, curl: null })).toBeNull();
  });
});
