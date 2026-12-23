/**
 * Which jobs the view lists first: the ones made without the person and never
 * switched on. A job someone paused is not one of them.
 *
 * @covers SCHED-15
 */
import { describe, expect, test } from "bun:test";
import { createJobsService } from "./jobs-service";
import { buildEngine, fakeRunner, migratedDb } from "./command-test-support";

function service() {
  const db = migratedDb();
  const clock = { now: new Date("2026-01-01T08:50:00.000Z") };
  const { engine } = buildEngine(db, fakeRunner().runner, clock);
  const jobs = createJobsService(db, { engine, now: () => clock.now, projectPath: () => null });
  const make = (extra: Record<string, unknown>) => jobs.create({
    name: "Tenders", schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
    action: { kind: "command", argv: ["true"], cwd: "/work/dir" }, ...extra,
  });
  return { db, clock, jobs, make };
}

describe("waitsForSwitchOn", () => {
  test("an agent's job the service paused waits until it is switched on", () => {
    const { clock, jobs, make } = service();
    const job = make({ createdBy: "agent:s1" });
    clock.now = new Date("2026-01-01T08:55:00.000Z");
    expect(job).toMatchObject({ enabled: false, waitsForSwitchOn: true });
    expect(jobs.update(job.id, { enabled: true }).waitsForSwitchOn).toBe(false);
    expect(jobs.update(job.id, { enabled: false }).waitsForSwitchOn).toBe(false);
  });

  test("an agent's job born off by the route waits too", () => {
    // The HTTP route turns `enabled` off before the service sees an unsigned create.
    const { make } = service();
    expect(make({ createdBy: "agent:s1", enabled: false }).waitsForSwitchOn).toBe(true);
  });

  test("a job born off that was touched afterwards no longer waits", () => {
    const { clock, jobs, make } = service();
    const job = make({ createdBy: "agent:s1", enabled: false });
    clock.now = new Date("2026-01-01T08:55:00.000Z");
    expect(jobs.update(job.id, { enabled: false }).waitsForSwitchOn).toBe(false);
  });

  test("a job the person or an importer made off is only paused, and a shadow job waits for nobody", () => {
    const { make } = service();
    expect(make({ enabled: false }).waitsForSwitchOn).toBe(false);
    expect(make({ createdBy: "importer", enabled: false }).waitsForSwitchOn).toBe(false);
    expect(make({ createdBy: "agent:s1", enabled: false, shadow: true }).waitsForSwitchOn).toBe(false);
  });
});
