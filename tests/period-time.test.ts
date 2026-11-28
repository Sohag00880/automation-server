import assert from "node:assert/strict";
import test from "node:test";
import { nextPeriodTime, SCHEDULE_TIMEZONE } from "../src/automation/period-time.js";
import { AutomationRunner } from "../src/automation/runner.js";

test("Bangladesh slots are anchored at :02, with exactly 24 hourly or 12 two-hourly slots daily", () => {
  assert.equal(SCHEDULE_TIMEZONE, "Asia/Dhaka");
  for (const period of [1, 2] as const) {
    let cursor = new Date("2026-11-11T00:00:00+06:00");
    for (let hour = 0; hour < 24; hour += period) {
      const next = nextPeriodTime(cursor, period);
      assert.equal(next.getTime(), new Date(`2026-11-11T${String(hour).padStart(2, "0")}:02:00+06:00`).getTime());
      cursor = next;
    }
    assert.equal(nextPeriodTime(cursor, period).getTime(), new Date("2026-11-12T00:02:00+06:00").getTime());
  }
  assert.equal(nextPeriodTime(new Date("2026-11-11T01:02:00+06:00"), 1).getTime(), new Date("2026-11-11T02:02:00+06:00").getTime());
  assert.equal(nextPeriodTime(new Date("2026-11-11T01:30:00+06:00"), 2).getTime(), new Date("2026-11-11T02:02:00+06:00").getTime());
  assert.equal(nextPeriodTime(new Date("2026-12-31T23:59:59+06:00"), 2).getTime(), new Date("2027-01-01T00:02:00+06:00").getTime());
});

test("Period batches pass only due sites to the queue and preserve the scheduled timestamp in history", async () => {
  const due = ["site-hourly", "site-two-hourly"];
  const scheduledFor = "2026-11-11T06:02:00.000Z";
  let recorded: unknown;
  const runner = new AutomationRunner({
    list: async (_owner, sites) => { assert.deepEqual(sites, due); return [{ id: "account", site_id: "site-hourly", site_name: "Hospital", username: "doctor" }]; },
    execute: async () => ({ state: "completed", message: "Done" }),
    history: { begin: async (_owner, options) => { recorded = options; return "history"; }, queue: async () => {}, result: async () => {}, finish: async () => {} },
  });
  await runner.enable("owner", true);
  runner.start("owner", { siteIds: due, scheduledFor });
  await runner.wait("owner");
  assert.deepEqual(recorded, { siteIds: due, scheduledFor });
  assert.equal(runner.status("owner").enabled, false);
  assert.equal(runner.status("owner").running, false);
});
