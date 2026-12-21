/**
 * THREE STATES OF ONE GLYPH, and which one wins.
 *
 * The blue body that plays the action says "it produces right now". The
 * indigo slow orbit says "it waits on something that is not you" (a sub-agent,
 * a process, a job, a card, the mail, a schedule). The amber one standing still
 * says "your move". Priority: waiting > working > pending, so in a rollup a
 * child that works makes the parent work.
 *
 * @covers BGVIS-01, BGVIS-10
 */
import { describe, expect, test } from "bun:test";
import { defaultLoaderActivity, loaderArcClass, loaderStateFor } from "./loaderState";
import { ON_FILL_TEXT_SOFT } from "../../lib/selectionStyles";

describe("loaderStateFor", () => {
  test("nothing in progress nor awaited draws nothing", () => {
    expect(loaderStateFor({ inProgress: false, waiting: false })).toBeNull();
    expect(loaderStateFor({ inProgress: false, waiting: false, pending: false })).toBeNull();
  });

  test("something that produces is the working body", () => {
    expect(loaderStateFor({ inProgress: true, waiting: false })).toBe("working");
  });

  test("a wait on work that is not the person, with nothing producing, is pending", () => {
    expect(loaderStateFor({ inProgress: false, waiting: false, pending: true })).toBe("pending");
  });

  test("in a rollup a child at work beats a child that waits: the parent works", () => {
    expect(loaderStateFor({ inProgress: true, waiting: false, pending: true })).toBe("working");
  });

  test("a wait for you wins over both", () => {
    expect(loaderStateFor({ inProgress: true, waiting: true })).toBe("waiting");
    expect(loaderStateFor({ inProgress: false, waiting: true, pending: true })).toBe("waiting");
    expect(loaderStateFor({ inProgress: true, waiting: true, pending: true })).toBe("waiting");
  });

  test("a wait for you with nothing in progress nor awaited draws nothing, as before", () => {
    expect(loaderStateFor({ inProgress: false, waiting: true })).toBeNull();
  });
});

describe("defaultLoaderActivity", () => {
  test("pending is the slow orbit, waiting the still pulse, working thinks", () => {
    expect(defaultLoaderActivity("pending")).toBe("sync");
    expect(defaultLoaderActivity("waiting")).toBe("wait");
    expect(defaultLoaderActivity("working")).toBe("think");
  });
});

describe("loaderArcClass", () => {
  test("the working arc is the primary ink", () => {
    const arc = loaderArcClass("working", false);
    expect(arc).toContain("text-[var(--primary)]");
  });

  test("the pending arc is indigo, the pending tone of statusVisual", () => {
    expect(loaderArcClass("pending", false)).toBe("text-indigo-600 dark:text-indigo-400");
  });

  test("on an attention fill the working and pending arcs take the fill's own soft ink, as the timestamp it replaces does", () => {
    // A folder with a finished child (blue fill) and one at work: a blue arc on
    // the blue fill is about 1.3:1 and the glyph vanishes; indigo is as faint.
    for (const state of ["working", "pending"] as const) {
      const arc = loaderArcClass(state, true);
      expect(arc).toContain(ON_FILL_TEXT_SOFT);
      expect(arc).not.toContain("text-[var(--primary)]");
    }
  });

  test("the wait keeps its amber on a fill", () => {
    expect(loaderArcClass("waiting", true)).toContain("text-amber-500");
  });
});
