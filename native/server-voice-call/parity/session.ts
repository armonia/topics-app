/** Scripts for the Gemini session, played by the Rust driver; what the Bun class did on them is in `../parity.cases.json`. */

export interface Script {
  name: string;
  error: boolean;
  /** the Rust functions the script goes through */
  of: string[];
  options: Record<string, unknown>;
  refuseFirst?: boolean;
  ops: Record<string, any>[];
}

const options = { key: "K &?è", model: "gemini-test-thinking", system: "S", tools: [], speaksWhileThinking: true, voice: "V", vocabulary: ["Ada"], thinkingLevel: "" };
const msg = (conn: number, m: unknown) => ({ op: "message", conn, data: Buffer.from(typeof m === "string" ? m : JSON.stringify(m)).toString("base64") });
const open = (conn: number) => ({ op: "open", conn });
const ready = (conn: number) => msg(conn, { setupComplete: {} });
const closed = (conn: number, code = 0, reason = "") => ({ op: "closed", conn, code, reason });
const send = (cmd: Record<string, unknown>) => ({ op: "send", cmd });
const slept = { op: "slept" };
const pcm = Buffer.from(new Int16Array([1, -2, 300]).buffer).toString("base64");

const everyCommand = [
  send({ type: "text", text: "saluta" }),
  send({ type: "audio", pcm }),
  send({ type: "streamEnd" }),
  send({ type: "note", text: "n" }),
  send({ type: "toolResponse", id: "1", name: "chiedi_a_jarvis", result: "r" }),
];

export const sessionScripts: Script[] = [
  {
    name: "commands wait for the session, its audio does not",
    error: false,
    of: ["send", "to_wire", "is_queued", "flush_waiting"],
    options,
    ops: [...everyCommand, open(1), ready(1), ...everyCommand],
  },
  {
    name: "a goAway, a resumption handle, a turn end",
    error: false,
    of: ["reconnect", "socket_message"],
    options,
    ops: [open(1), ready(1), msg(1, { sessionResumptionUpdate: { newHandle: "H9", resumable: true } }), msg(1, { goAway: {} }), msg(1, { serverContent: { turnComplete: true } }), closed(1, 1000), slept, open(2), ready(2)],
  },
  {
    name: "a forgotten session, a broken socket, garbage and late words",
    error: true,
    of: ["socket_message", "socket_closed", "socket_error", "socket_open", "send", "to_wire", "is_queued", "flush_waiting", "reconnect", "connector", "is_open"],
    options,
    ops: [
      open(1), ready(1), msg(1, { sessionResumptionUpdate: { newHandle: "H1" } }), msg(1, "not json"), msg(1, "[1]"),
      { op: "error", conn: 1 }, closed(1, 1011, "Internal error"), send({ type: "text", text: "in the gap" }), send({ type: "audio", pcm }),
      ready(1), slept, open(2), { op: "break", v: true }, ready(2), send({ type: "text", text: "lost" }), { op: "break", v: false }, send({ type: "note", text: "after" }),
      closed(2, 1008, "BidiGenerateContent session not found or expired"), slept, open(3), ready(3), closed(1, 1008, "expired"),
    ],
  },
  {
    name: "four attempts and the line is gone",
    error: true,
    of: ["reconnect", "socket_closed", "close", "send"],
    options,
    ops: [closed(1, 1007, "bad setup"), slept, closed(2, 1007, "bad setup"), slept, closed(3), slept, closed(4, 1007, "bad setup"), slept, send({ type: "text", text: "x" }), { op: "close" }],
  },
  {
    name: "a socket that cannot be made, then one that never opens",
    error: true,
    of: ["reconnect", "open_timeout", "connector"],
    options,
    refuseFirst: true,
    ops: [{ op: "refuse", v: false }, slept, { op: "open_timeout", conn: 2 }, closed(2), slept, { op: "open_timeout", conn: 2 }, open(3), { op: "open_timeout", conn: 3 }, { op: "close" }, closed(3, 1000), slept],
  },
];
