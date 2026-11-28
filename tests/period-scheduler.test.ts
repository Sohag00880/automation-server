import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import "dotenv/config";

test("Persistent period scheduler filters due sites, deduplicates slots, waits while busy, stops and recovers pending jobs", { skip: !process.env.DATABASE_URL }, async () => {
  const schema = `period_test_${randomUUID().replaceAll("-", "")}`;
  const previousUrl = process.env.DATABASE_URL, previousOptions = process.env.PGOPTIONS;
  const connection = new URL(process.env.DATABASE_URL!);
  if (connection.hostname.endsWith(".neon.tech")) connection.hostname = connection.hostname.replace("-pooler.", ".");
  process.env.DATABASE_URL = connection.toString();
  const database = new pg.Pool({ connectionString: connection.toString(), connectionTimeoutMillis: 10000 });
  let created = false, appPool: pg.Pool | undefined;
  let shutdown: (() => Promise<void>) | undefined;
  try {
    await database.query(`CREATE SCHEMA "${schema}"`); created = true;
    process.env.PGOPTIONS = `-c search_path=${schema}`;
    const { pool } = await import("../src/config/database.js"); appPool = pool;
    await (await import("../src/db/migrate.js")).migrate();
    const { AutomationRunner } = await import("../src/automation/runner.js");
    const { PeriodScheduler } = await import("../src/automation/period-scheduler.js");
    const { history, recoverAutomationHistory } = await import("../src/automation/history.js");
    const owner = randomUUID(), other = randomUUID();
    await pool.query("INSERT INTO users(id,username,password_hash,role) VALUES($1,'period.admin','fixture','admin'),($2,'other.admin','fixture','admin')", [owner, other]);
    const hourly = randomUUID(), twoHourly = randomUUID(), unscheduled = randomUUID();
    for (const [id, period, name] of [[hourly, 1, "Hourly"], [twoHourly, 2, "Two-hourly"], [unscheduled, null, "Manual only"]] as const) {
      await pool.query("INSERT INTO sites(id,owner_id,name,url,period_hours) VALUES($1,$2,$3,$4,$5)", [id, owner, name, `https://${id}.example/`, period]);
    }
    for (const [site, username] of [[hourly, "a1"], [hourly, "a2"], [twoHourly, "b1"], [unscheduled, "c1"]]) {
      await pool.query("INSERT INTO site_accounts(id,site_id,username) VALUES($1,$2,$3)", [randomUUID(), site, username]);
    }
    const visits: string[] = [];
    const runner = new AutomationRunner({
      history,
      list: async (ownerId, sites) => (await pool.query("SELECT a.id,a.site_id,a.username,s.name AS site_name FROM site_accounts a JOIN sites s ON s.id=a.site_id WHERE s.owner_id=$1 AND ($2::uuid[] IS NULL OR (s.id=ANY($2) AND s.period_hours IS NOT NULL)) ORDER BY s.created_at DESC,a.created_at", [ownerId, sites ?? null])).rows,
      // External page actions are deliberately isolated from scheduling tests.
      execute: async (_owner, account) => { visits.push(account.username); return { state: "completed", message: "Fixture finished and closed" }; },
    });
    const scheduler = new PeriodScheduler(runner); shutdown = () => scheduler.shutdown();
    const armAt = new Date("2026-11-11T05:59:00+06:00"), six = new Date("2026-11-11T06:02:00+06:00");
    const armed = await scheduler.enable(owner, armAt);
    assert.equal(armed.enabled, true); assert.equal(armed.timezone, "Asia/Dhaka");
    assert.equal(armed.next_run_at, six.toISOString());
    assert.equal(visits.length, 0, "Enabling must not run immediately");
    await assert.rejects(scheduler.enable(other, armAt), /at least one site/);
    assert.equal((await scheduler.status(other)).enabled, false);
    const settled = async (expected: number) => {
      for (let i = 0; i < 200; i++) {
        const records = await pool.query("SELECT * FROM automation_runs WHERE owner_id=$1 AND mode='period' ORDER BY started_at", [owner]);
        const pending = await pool.query("SELECT id FROM automation_period_jobs WHERE owner_id=$1", [owner]);
        if (records.rowCount === expected && records.rows.every(run => run.state !== "running") && !pending.rowCount && !runner.status(owner).running) return records.rows;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.fail("Period run did not settle");
    };
    await scheduler.tick(new Date("2026-11-11T06:01:59+06:00"));
    await new Promise(resolve => setTimeout(resolve, 100)); assert.equal(visits.length, 0);
    await Promise.all([scheduler.tick(six), scheduler.tick(six)]);
    const first = await settled(1);
    assert.equal(first[0].processed, 3); assert.equal(new Date(first[0].scheduled_for).getTime(), six.getTime());
    assert.deepEqual([...visits].sort(), ["a1", "a2", "b1"]);
    assert.equal(runner.status(owner).enabled, false); assert.equal((await scheduler.status(owner)).enabled, true);
    await scheduler.tick(six); await new Promise(resolve => setTimeout(resolve, 100)); await settled(1);
    assert.equal(visits.length, 3, "The same slot must not run twice");
    const slots = (await scheduler.status(owner)).sites;
    assert.equal(new Date(slots.find(site => site.id === hourly).next_run_at).getTime(), new Date("2026-11-11T07:02:00+06:00").getTime());
    assert.equal(new Date(slots.find(site => site.id === twoHourly).next_run_at).getTime(), new Date("2026-11-11T08:02:00+06:00").getTime());
    const restarted = new PeriodScheduler(runner);
    await restarted.recover();
    await restarted.tick(new Date("2026-11-11T07:02:00+06:00"));
    const second = await settled(2);
    assert.equal(second[1].processed, 2); assert.deepEqual(visits.slice(3).sort(), ["a1", "a2"]);
    // An existing run blocks the due slot without advancing next_run_at.
    await runner.enable(owner, true); runner.start(owner);
    await restarted.tick(new Date("2026-11-11T08:02:00+06:00"));
    await runner.wait(owner);
    const stillDue = (await scheduler.status(owner)).sites.find(site => site.id === hourly);
    assert.equal(new Date(stillDue.next_run_at).getTime(), new Date("2026-11-11T08:02:00+06:00").getTime());
    await scheduler.disable(owner);
    const visitsBeforeOff = visits.length;
    await restarted.tick(new Date("2026-11-11T08:02:00+06:00"));
    await new Promise(resolve => setTimeout(resolve, 100)); assert.equal(visits.length, visitsBeforeOff);
    assert.equal((await scheduler.status(owner)).enabled, false);
    // Simulate a restart after a due batch was durably queued and the site
    // timestamps advanced, before any account action was dispatched.
    await scheduler.enable(owner, new Date("2026-11-11T08:59:00+06:00"));
    await pool.query("UPDATE sites SET next_run_at=$1 WHERE owner_id=$2 AND period_hours IS NOT NULL", [new Date("2026-11-11T10:02:00+06:00"), owner]);
    await pool.query("INSERT INTO automation_period_jobs(id,owner_id,site_ids,scheduled_for) VALUES($1,$2,$3,$4)", [randomUUID(), owner, [hourly], new Date("2026-11-11T09:02:00+06:00")]);
    const recovered = new PeriodScheduler(runner); await recovered.recover();
    await recovered.tick(new Date("2026-11-11T09:03:00+06:00"));
    const third = await settled(3); assert.equal(third[2].processed, 2);
    // Already-running jobs are marked interrupted and are not replayed.
    const interrupted = await history.begin(owner, { scheduledFor: "2026-11-11T04:02:00.000Z" });
    await pool.query("INSERT INTO automation_period_jobs(id,owner_id,site_ids,scheduled_for,state) VALUES($1,$2,$3,now(),'running')", [randomUUID(), owner, [hourly]]);
    await recoverAutomationHistory(); await recovered.recover();
    assert.equal((await pool.query("SELECT state FROM automation_runs WHERE id=$1", [interrupted])).rows[0].state, "interrupted");
    assert.equal((await scheduler.status(owner)).enabled, true, "Restart must retain period mode");
    assert.equal((await pool.query("SELECT id FROM automation_period_jobs WHERE owner_id=$1", [owner])).rowCount, 0);
    await scheduler.disable(owner); await recovered.shutdown(); await restarted.shutdown();
  } finally {
    if (shutdown) await shutdown();
    if (appPool) await appPool.end();
    if (created) await database.query(`DROP SCHEMA "${schema}" CASCADE`);
    await database.end();
    process.env.DATABASE_URL = previousUrl;
    if (previousOptions === undefined) delete process.env.PGOPTIONS; else process.env.PGOPTIONS = previousOptions;
  }
});
