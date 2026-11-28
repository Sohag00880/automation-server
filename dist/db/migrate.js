import { readFile } from "node:fs/promises";
import { pool } from "../config/database.js";
export async function migrate() {
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(8364127)");
        await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
        for (const name of ["001_accounts.sql", "002_sites.sql", "003_site_accounts.sql", "004_login_required.sql", "005_automation_history.sql", "006_period_automation.sql", "007_site_account_passwords.sql", "008_account_ledger.sql", "009_deposit_limits.sql", "010_game_text.sql"]) {
            const existing = await client.query("SELECT name FROM schema_migrations WHERE name = $1", [name]);
            if (!existing.rowCount) {
                await client.query(await readFile(new URL(`../../db/migrations/${name}`, import.meta.url), "utf8"));
                await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
            }
        }
        await client.query("COMMIT");
    }
    catch (error) {
        await client.query("ROLLBACK");
        throw error;
    }
    finally {
        client.release();
    }
}
