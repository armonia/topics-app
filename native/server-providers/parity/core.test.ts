/**
 * @covers RUSTSRV-05
 * `src/core` (how a turn ended, the alternating history) against what Bun's
 * `stop-reason.ts` and `normalize-history.ts` answered on the same inputs,
 * recorded in `core.cases.json`.
 *
 *   cargo build --release --manifest-path native/server-providers/Cargo.toml
 *   bun test ./native/server-providers/parity
 */
import { afterAll, describe, expect, test } from "bun:test";
import { recordedCases } from "../../recorded";
import { caseKey, startDriver } from "./harness";

const cases = recordedCases(import.meta.path);
const driver = startDriver();
afterAll(() => driver.stop());

async function same(op: string, input: unknown) {
  expect({ input, ...(await driver.ask(op, input)) }).toEqual({ input, ...cases.take<object>(caseKey(op, input)) });
}

const MESSAGES = [
  "", "ABORTED", "ABORTED ", "SESSION_RESET", "PROCESS_DIED: exit 1", "wall-clock limit", "Wall-Clock",
  "max tokens reached", "maximum_tokens", "context length was exceeded", "context window. exceeded", "prompt is too long",
  "too many tokens", "error_max_turns", "max turns reached", "the model refused", "refusals", "unrefused",
  "stop_reason: refusal", "declined to answer", "rate limit", "rate_limit_error", "overloaded_error", "API 429", "API 4290",
  "you've hit your weekly limit", "Your credit balance is too low", "HTTP 402", "status 4020", "payment required",
  "plans & billing", "boom",
];
const CAUSES = [...["user", "watchdog", "wall-clock", "server-shutdown", "stall", "tool-budget", "session-reset", "process-died",
  "turn-in-flight", "superseded", "provider-error", "rate-limit", "refusal", "api-unavailable", "broker-died"], null];

describe("how a turn ended", () => {
  test("classifyTurnError", async () => {
    for (const message of MESSAGES) {
      for (const fallback of [null, "watchdog", "server-shutdown"] as const) {
        await same("core.classifyTurnError", { message, fallback });
      }
    }
  });

  test("classifyResultEvent", async () => {
    const events: Record<string, unknown>[] = [{}, { subtype: "success", result: "rate limit" }, { is_error: "true" }, { subtype: 3, is_error: true }];
    for (const message of MESSAGES) {
      events.push({ is_error: true, result: message }, { subtype: "error_during_execution", errors: [message, 5, null, {}, [1, 2]] });
    }
    for (const status of [undefined, null, 200, 499, 500, 529, "500"]) {
      events.push({ is_error: true, terminal_reason: "api_error", api_error_status: status });
    }
    for (const event of events) await same("core.classifyResultEvent", event);
  });

  test("verdicts and sentences", async () => {
    for (const end of ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled", "error"] as const) {
      for (const cause of CAUSES) {
        const info = cause ? { end, cause } : { end };
        await same("core.describe", info);
        await same("core.verdicts", info);
      }
    }
    for (const value of [...CAUSES, "end_turn", "error", 3, {}]) {
      await same("core.isStopCause", value);
      await same("core.isAcpStopReason", value);
    }
  });
});

test("normalizeAlternating", async () => {
  const m = (role: string, content: string) => ({ role, content });
  const histories = [
    [], [m("assistant", "a"), m("system", "s"), m("user", "u"), m("assistant", " \n"), m("user", "v")],
    [m("user", "\ufeff"), m("user", "x"), m("assistant", "y"), m("assistant", "z"), m("user", "è ")],
  ];
  for (const history of histories) await same("core.normalizeAlternating", history);
});
