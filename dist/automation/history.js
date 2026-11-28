import { randomUUID } from "node:crypto";
import { pool } from "../config/database.js";
export async function recoverAutomationHistory() {
    await pool.query("UPDATE automation_runs SET state = 'interrupted', finished_at = now(), message = 'Server restarted before this run finished. Automation was not resumed.' WHERE state = 'running'");
}
export const history = {
    async begin(ownerId, options = {}) {
        const id = randomUUID();
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [ownerId]);
            await client.query("INSERT INTO automation_runs (id, owner_id, state, mode, scheduled_for) VALUES ($1, $2, 'running', $3, $4)", [id, ownerId, options.scheduledFor ? "period" : "now", options.scheduledFor ?? null]);
            await client.query("COMMIT");
        }
        catch (error) {
            await client.query("ROLLBACK");
            throw error;
        }
        finally {
            client.release();
        }
        return id;
    },
    async queue(id, total) {
        await pool.query("UPDATE automation_runs SET total = $2 WHERE id = $1", [id, total]);
    },
    async result(id, account, outcome, position) {
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            await client.query("INSERT INTO automation_run_accounts (id, run_id, account_id, site_id, site_name, username, state, message, position) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [randomUUID(), id, account.id, account.site_id, account.site_name, account.username, outcome.state, outcome.message, position]);
            await client.query("UPDATE automation_runs SET processed = processed + 1 WHERE id = $1", [id]);
            await client.query("COMMIT");
        }
        catch (error) {
            await client.query("ROLLBACK");
            throw error;
        }
        finally {
            client.release();
        }
    },
    async finish(id, state, message) {
        await pool.query("UPDATE automation_runs SET state = $2, message = $3, finished_at = now() WHERE id = $1", [id, state, message]);
    },
};
export async function deleteHistory(ownerId, id) {
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [ownerId]);
        const active = await client.query("SELECT id FROM automation_runs WHERE owner_id = $1 AND state = 'running'", [ownerId]);
        if (active.rowCount)
            throw Object.assign(new Error("Stop automation before deleting history."), { status: 409 });
        const result = await client.query(`DELETE FROM automation_runs WHERE owner_id = $1${id ? " AND id = $2" : ""} RETURNING id`, id ? [ownerId, id] : [ownerId]);
        await client.query("COMMIT");
        return result.rowCount ?? 0;
    }
    catch (error) {
        await client.query("ROLLBACK");
        throw error;
    }
    finally {
        client.release();
    }
}
