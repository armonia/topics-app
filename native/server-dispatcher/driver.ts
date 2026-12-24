/**
 * The Rust side of the parity tests: the `parity` binary, one JSON line per call.
 * The functions it knows are listed per module in `src/bin/parity/`.
 */
import { join } from "node:path";

export type Reply = { ok?: unknown; err?: string };

/** Answers a question the Rust side asks in the middle of a call. */
export type Answerer = (name: string, args: unknown[]) => unknown;

export function startDriver() {
  let answerer: Answerer = () => null;
  const binary = join(import.meta.dir, "target/debug", process.platform === "win32" ? "parity.exe" : "parity");
  const child = Bun.spawn([binary], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const waiting: Array<{ done: (line: string) => void; fail: (error: Error) => void }> = [];

  void (async () => {
    let buffered = "";
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      buffered += decoder.decode(chunk, { stream: true });
      for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
        const line = buffered.slice(0, at);
        buffered = buffered.slice(at + 1);
        if (!line.startsWith('{"args":') && !line.startsWith('{"ask":')) {
          waiting.shift()?.done(line);
          continue;
        }
        const { ask: name, args } = JSON.parse(line) as { ask: string; args: unknown[] };
        let answer: unknown = null;
        try { answer = answerer(name, args) ?? null; } catch (error) { console.error(`parity: ${name} threw`, error); }
        child.stdin.write(`${JSON.stringify(answer)}\n`);
        void child.stdin.flush();
      }
    }
    for (const w of waiting.splice(0)) w.fail(new Error("the parity driver ended"));
  })();

  const ask = (fn: string, args: unknown) => new Promise<Reply>((done, fail) => {
    waiting.push({ done: (line) => done(JSON.parse(line) as Reply), fail });
    child.stdin.write(`${JSON.stringify({ fn, args })}\n`);
    void child.stdin.flush();
  });

  return {
    ask,
    /** Sets who answers the Rust side's questions. */
    answer(next: Answerer): void { answerer = next; },
    /** The value of a call that must succeed. */
    async call(fn: string, args: unknown = {}): Promise<unknown> {
      const reply = await ask(fn, args);
      if (reply.err !== undefined) throw new Error(`${fn}: ${reply.err}`);
      return reply.ok;
    },
    stop: () => void child.stdin.end(),
  };
}

export type Driver = ReturnType<typeof startDriver>;
