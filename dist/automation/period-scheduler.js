import { randomUUID } from "node:crypto";
import { pool } from "../config/database.js";
import { automationRunner } from "./service.js";
import { nextPeriodTime, SCHEDULE_TIMEZONE } from "./period-time.js";
export class PeriodScheduler {
    runner;
    constructor(runner = automationRunner) {
        this.runner = runner;
    }
    timer;
    ticking = false;
    closing = false;
    active = new Map();
    async status(ownerId) {
        const settings = await pool.query("SELECT enabled, timezone FROM automation_schedules WHERE owner_id=$1", [ownerId]);
        const sites = await pool.query("SELECT s.id, s.name, s.period_hours, s.next_run_at, (SELECT count(*)::int FROM site_accounts a WHERE a.site_id=s.id) AS account_count FROM sites s WHERE s.owner_id=$1 AND s.period_hours IS NOT NULL ORDER BY s.next_run_at, s.created_at DESC", [ownerId]);
        const enabled = settings.rows[0]?.enabled ?? false;
        const next = sites.rows.filter(site => site.account_count > 0 && site.next_run_at).map(site => new Date(site.next_run_at).getTime());
        return { enabled, timezone: SCHEDULE_TIMEZONE, next_run_at: enabled && next.length ? new Date(Math.min(...next)).toISOString() : null, sites: sites.rows };
    }
    async enable(ownerId, now = new Date()) {
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`schedule:${ownerId}`]);
            if (this.runner.status(ownerId).running)
                throw Object.assign(new Error("Wait for the current run to finish before enabling period mode."), { status: 409 });
            const sites = await client.query("SELECT id, period_hours FROM sites WHERE owner_id=$1 AND period_hours IS NOT NULL FOR UPDATE", [ownerId]);
            if (!sites.rowCount)
                throw Object.assign(new Error("Save a 1-hour or 2-hour period on at least one site first."), { status: 400 });
            const previous = await client.query("SELECT enabled FROM automation_schedules WHERE owner_id=$1", [ownerId]);
            if (!previous.rows[0]?.enabled) {
                for (const site of sites.rows)
                    await client.query("UPDATE sites SET next_run_at=$2 WHERE id=$1", [site.id, nextPeriodTime(now, site.period_hours)]);
            }
            await client.query("INSERT INTO automation_schedules(owner_id,enabled) VALUES($1,TRUE) ON CONFLICT(owner_id) DO UPDATE SET enabled=TRUE", [ownerId]);
            await client.query("COMMIT");
        }
        catch (error) {
            await client.query("ROLLBACK");
            throw error;
        }
        finally {
            client.release();
        }
        // Arm only the timer: enabling period mode never starts a run immediately.
        return this.status(ownerId);
    }
    async disable(ownerId, stopCurrent = true) {
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`schedule:${ownerId}`]);
            await client.query("UPDATE automation_schedules SET enabled=FALSE WHERE owner_id=$1", [ownerId]);
            await client.query("DELETE FROM automation_period_jobs WHERE owner_id=$1 AND state='pending'", [ownerId]);
            await client.query("COMMIT");
        }
        catch (error) {
            await client.query("ROLLBACK");
            throw error;
        }
        finally {
            client.release();
        }
        if (stopCurrent)
            await this.runner.enable(ownerId, false);
    }
    async recover() {
        // Interrupted jobs are not replayed: an external click may already have
        // happened. Pending jobs remain durable; future slots remain enabled.
        await pool.query("DELETE FROM automation_period_jobs WHERE state='running'");
    }
    start() {
        if (this.timer)
            return;
        this.closing = false;
        this.timer = setInterval(() => { void this.tick(); }, 15000);
        this.timer.unref();
        void this.tick();
    }
    async tick(now = new Date()) {
        if (this.ticking || this.closing)
            return;
        this.ticking = true;
        try {
            const owners = await pool.query("SELECT s.owner_id FROM automation_schedules s JOIN users u ON u.id=s.owner_id WHERE s.enabled AND u.role='admin'");
            for (const { owner_id: ownerId } of owners.rows) {
                if (this.closing || this.active.has(ownerId) || this.runner.status(ownerId).running)
                    continue;
                const task = this.run(ownerId, now).catch(error => { console.error("Period automation could not run:", error.message); });
                this.active.set(ownerId, task);
                void task.finally(() => this.active.delete(ownerId));
            }
        }
        catch (error) {
            console.error("Period scheduler could not check due sites:", error.message);
        }
        finally {
            this.ticking = false;
        }
    }
    async run(ownerId, now) {
        const client = await pool.connect();
        let jobId;
        let started = false;
        try {
            await client.query("BEGIN");
            await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`schedule:${ownerId}`]);
            const settings = await client.query("SELECT enabled FROM automation_schedules WHERE owner_id=$1", [ownerId]);
            if (!settings.rows[0]?.enabled || this.closing || this.runner.status(ownerId).running) {
                await client.query("COMMIT");
                return;
            }
            let job = (await client.query("SELECT * FROM automation_period_jobs WHERE owner_id=$1 AND state='pending'", [ownerId])).rows[0];
            if (!job) {
                const due = await client.query("SELECT s.id, s.period_hours, s.next_run_at FROM sites s WHERE s.owner_id=$1 AND s.period_hours IS NOT NULL AND s.next_run_at <= $2 AND EXISTS (SELECT 1 FROM site_accounts a WHERE a.site_id=s.id) ORDER BY s.created_at DESC, s.id FOR UPDATE", [ownerId, now]);
                if (!due.rowCount) {
                    await client.query("COMMIT");
                    return;
                }
                job = { id: randomUUID(), site_ids: due.rows.map(site => site.id), scheduled_for: new Date(Math.min(...due.rows.map(site => new Date(site.next_run_at).getTime()))) };
                await client.query("INSERT INTO automation_period_jobs(id,owner_id,site_ids,scheduled_for) VALUES($1,$2,$3,$4)", [job.id, ownerId, job.site_ids, job.scheduled_for]);
                for (const site of due.rows)
                    await client.query("UPDATE sites SET next_run_at=$2 WHERE id=$1", [site.id, nextPeriodTime(now, site.period_hours)]);
                // Persist the pending job before claiming it so a process restart cannot
                // lose the gap between advancing the schedule and starting the work.
                await client.query("COMMIT");
                await client.query("BEGIN");
                await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`schedule:${ownerId}`]);
                const stillEnabled = await client.query("SELECT enabled FROM automation_schedules WHERE owner_id=$1", [ownerId]);
                const pending = await client.query("SELECT id FROM automation_period_jobs WHERE id=$1 AND state='pending'", [job.id]);
                if (!stillEnabled.rows[0]?.enabled || !pending.rowCount || this.closing || this.runner.status(ownerId).running) {
                    await client.query("COMMIT");
                    return;
                }
            }
            jobId = job.id;
            await client.query("UPDATE automation_period_jobs SET state='running' WHERE id=$1", [job.id]);
            await this.runner.enable(ownerId, true);
            if (this.closing) {
                await client.query("UPDATE automation_period_jobs SET state='pending' WHERE id=$1", [job.id]);
                await this.runner.enable(ownerId, false);
                await client.query("COMMIT");
                return;
            }
            this.runner.start(ownerId, { siteIds: job.site_ids, scheduledFor: new Date(job.scheduled_for).toISOString() });
            started = true;
            await client.query("COMMIT");
        }
        catch (error) {
            await client.query("ROLLBACK");
            if (started)
                await this.runner.enable(ownerId, false);
            throw error;
        }
        finally {
            client.release();
        }
        if (started) {
            await this.runner.wait(ownerId);
            await pool.query("DELETE FROM automation_period_jobs WHERE id=$1", [jobId]);
        }
    }
    async shutdown() {
        this.closing = true;
        clearInterval(this.timer);
        this.timer = undefined;
        await this.runner.shutdown();
        await Promise.allSettled([...this.active.values()]);
    }
}
export const periodScheduler = new PeriodScheduler();
