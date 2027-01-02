/**
 * The comparison itself: a difference a client would feel must survive the masking.
 *
 * @covers RUSTSRV-01
 */
import { expect, test } from "bun:test";
import { headersOf, maskInstalled, normalize, shapeOf } from "./normalize";
import { maskStamps } from "./slices/s8";

test("a removed Access-Control-Expose-Headers is seen", () => {
  const exposed = new Response(null, { headers: { "access-control-expose-headers": "ETag" } });
  expect(headersOf(exposed)).not.toEqual(headersOf(new Response(null)));
});

test("a date in another form is seen, another instant in the same form is not", () => {
  const of = (at: string) => normalize({ createdAt: at }, []);
  expect(of("2026-01-02T03:04:05.000Z")).toEqual(of("2027-11-12T13:14:15.999Z"));
  expect(of("2026-01-02T03:04:05.000Z")).not.toEqual(of("2026-01-02 03:04:05.000Z"));
  expect(of("2026-01-02T03:04:05.000Z")).not.toEqual(of("2026-01-02T03:04:05Z"));
});

test("seconds in place of milliseconds are seen", () => {
  const of = (at: number) => normalize({ updatedAt: at }, []);
  expect(of(1_800_000_000_000)).toEqual(of(1_800_000_000_999));
  expect(of(1_800_000_000_000)).not.toEqual(of(1_800_000_000));
});

test("the name of an installed program, or its absence, is not compared", () => {
  const of = (engine: unknown) => maskInstalled(shapeOf({ chromium: { engine } }), ["chromium.engine"]);
  expect(of("Some Browser")).toEqual(of(null));
  expect(of(3)).not.toEqual(of(null));
});

test("a backup taken in the same millisecond as the previous one reads like any backup", () => {
  const of = (backup: string) => {
    const body = { backup };
    maskStamps(body);
    return body.backup;
  };
  expect(of("settings.json.2026-01-02T03-04-05-000Z-1.bak")).toBe(of("settings.json.2026-01-02T03-04-05-000Z.bak"));
  // Only the collision suffix: a name that follows a day stays.
  expect(of("memory-archive/2026-01-02-old-notes")).toBe("memory-archive/<stamp>-old-notes");
});
