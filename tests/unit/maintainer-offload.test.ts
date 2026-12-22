import { describe, expect, test } from "bun:test";
import { cureCommand, deadManSwitch, orphanRunnerFinding, emptyState, type Action, type Finding, processFindings } from "../../scripts/maintainer-core";
import { stripExecuted } from "../../scripts/offload-strip";

/** @covers MACHINE-31 */
describe("maintainer core", () => {
  const f: Finding = { key: "disk", title: "Disk low", facts: "9% free", persist: 2 };
  test("waits for persistence, opens one card, refreshes after 6h, closes on green", () => {
    const st = emptyState();
    const acts: Action[] = [];
    const act = (a: Action) => acts.push(a);
    processFindings([f], st, 0, act);
    expect(acts).toHaveLength(0);
    processFindings([f], st, 60, act);
    expect(acts.map((a) => a.kind)).toEqual(["card"]);
    processFindings([f], st, 120, act);
    expect(acts).toHaveLength(1);
    processFindings([f], st, 60 + 6 * 3600, act);
    expect(acts[1]).toMatchObject({ kind: "card", update: true });
    processFindings([], st, 99999, act);
    expect(acts[2]).toMatchObject({ kind: "resolved", key: "fault-maint-disk" });
    expect(st.open).toEqual({});
  });
  test("a cure replaces the card; a decision also asks", () => {
    const acts: Action[] = [];
    const act = (a: Action) => acts.push(a);
    processFindings([{ key: "g", title: "t", facts: "", cure: { kind: "reload", target: "x" } }], emptyState(), 0, act);
    expect(acts).toEqual([{ kind: "cure", cure: "reload", target: "x" }]);
    acts.length = 0;
    processFindings([{ key: "d", title: "t", facts: "", decision: "pick" }], emptyState(), 0, act);
    expect(acts.map((a) => a.kind)).toEqual(["card", "ask"]);
  });
  test("dry run records nothing", () => {
    const st = emptyState();
    const acts: Action[] = [];
    const said = processFindings([{ key: "k", title: "t", facts: "" }], st, 0, (a) => acts.push(a), true);
    expect(said).toEqual(["card: t"]);
    expect(acts).toHaveLength(0);
    expect(st.open).toEqual({});
  });
  test("dead man's switch fires only when the beat is too old", () => {
    expect(deadManSwitch(10, 45)).toEqual([]);
    expect(deadManSwitch(60, 45).map((a) => a.kind)).toEqual(["card", "ask"]);
  });
});

describe("offload strip", () => {
  test("drops quoted text, comments and heredoc bodies", () => {
    expect(stripExecuted('echo "run pytest later"')).not.toContain("pytest");
    expect(stripExecuted("grep 'tsc' f")).not.toContain("tsc");
    expect(stripExecuted("cat <<EOF\npytest here\nEOF\n")).not.toContain("pytest");
    expect(stripExecuted("ls # pytest")).not.toContain("pytest");
  });
  test("keeps what the shell executes", () => {
    expect(stripExecuted('bash -c "pytest -x"')).toContain("pytest");
    expect(stripExecuted('timeout 5 bash -lc "tsc"')).toContain("tsc");
    expect(stripExecuted('echo "$(pytest)"')).toContain("pytest");
    expect(stripExecuted("bash <<EOF\npytest\nEOF\n")).toContain("pytest");
    expect(stripExecuted("echo `tsc`")).toContain("tsc");
  });
});

/** @covers MACHINE-31 */
describe("orphan runner cure", () => {
  test("two rounds with no open job on GitHub restart only that runner; a busy runner is left alone", () => {
    const st = emptyState();
    const acts: Action[] = [];
    const f = orphanRunnerFinding("3", 0) as Finding;
    processFindings([f], st, 0, (a) => acts.push(a));
    expect(acts).toHaveLength(0);
    processFindings([f], st, 60, (a) => acts.push(a));
    expect(acts).toEqual([{ kind: "cure", cure: "restart-runner", target: "3" }]);
    expect(cureCommand("restart-runner", "3")).toEqual({
      command: ["systemctl", "restart", "ci-runner@3"],
      log: "restarted ci-runner@3: orphan worker on a job closed on GitHub",
    });
    expect(orphanRunnerFinding("3", 1)).toBeNull();
    expect(orphanRunnerFinding("3", null)).toBeNull();
    expect(cureCommand("restart-runner", "3; reboot")).toBeNull();
  });
});
