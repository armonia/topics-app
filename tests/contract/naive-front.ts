/**
 * A front server done WRONG, to see the contract go red: it starts Bun behind a
 * byte forwarder, so Bun sees every caller arrive from loopback.
 *
 *   TOPICS_CONTRACT_SERVER_CMD='["bun","tests/contract/naive-front.ts"]' bun run test:contract
 *
 * Expected: the LAN cases of `boundary.test.ts` fail, the rest passes.
 */
const port = Number(process.env.PORT);
const behind = port + 1 > 65535 ? port - 1 : port + 1;

const server = Bun.spawn(["bun", "--no-env-file", "server.ts"], {
  env: { ...process.env, PORT: String(behind), BUN_PORT: String(behind), SERVER_HOST: "127.0.0.1" },
  stdout: "inherit",
  stderr: "inherit",
});
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => server.kill(signal));
void server.exited.then((code) => process.exit(code));

interface Pipe { other: import("bun").Socket<Pipe> | null; queue: Uint8Array[] }

function forward(to: import("bun").Socket<Pipe>, chunk: Uint8Array): void {
  const queue = to.data.queue;
  if (!queue.length) {
    const written = to.write(chunk);
    if (written < chunk.byteLength) queue.push(chunk.slice(Math.max(0, written)));
  } else queue.push(chunk.slice());
}

function drain(socket: import("bun").Socket<Pipe>): void {
  const queue = socket.data.queue;
  while (queue.length) {
    const written = socket.write(queue[0]!);
    if (written < queue[0]!.byteLength) {
      queue[0] = queue[0]!.slice(Math.max(0, written));
      return;
    }
    queue.shift();
  }
}

Bun.listen<Pipe>({
  hostname: "0.0.0.0",
  port,
  socket: {
    open(client) {
      client.data = { other: null, queue: [] };
      const pending: Uint8Array[] = [];
      (client as any).pending = pending;
      void Bun.connect<Pipe>({
        hostname: "127.0.0.1",
        port: behind,
        socket: {
          open(upstream) {
            upstream.data = { other: client, queue: [] };
            client.data.other = upstream;
            for (const chunk of pending.splice(0)) forward(upstream, chunk);
          },
          data(upstream, chunk) { forward(upstream.data.other!, chunk); },
          drain,
          close(upstream) { upstream.data.other?.end(); },
          error(upstream) { upstream.data.other?.end(); },
        },
      }).catch(() => client.end());
    },
    data(client, chunk) {
      if (client.data.other) forward(client.data.other, chunk);
      else (client as any).pending.push(chunk.slice());
    },
    drain,
    close(client) { client.data.other?.end(); },
    error(client) { client.data.other?.end(); },
  },
});
