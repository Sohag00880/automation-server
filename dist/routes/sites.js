import { randomUUID } from "node:crypto";
import { Router } from "express";
import { pool } from "../config/database.js";
import { requireAuth } from "../middleware/auth.js";
import { accountsForSiteRouter } from "./site-accounts.js";
import { nextPeriodTime } from "../automation/period-time.js";
import { startReflexGame } from "../browser/reflex-game.js";
import { closeBrowser, isBrowserOpen, openBrowser, removeBrowserAccounts } from "../browser/manager.js";
export const sitesRouter = Router();
sitesRouter.use(requireAuth, (_req, res, next) => {
    if (res.locals.user.role !== "admin") {
        res.status(403).json({ message: "Only admins can manage sites" });
        return;
    }
    next();
});
function parseSite(body) {
    if (!body || typeof body !== "object")
        return null;
    const { name, url, periodHours } = body;
    if (periodHours !== undefined && periodHours !== null && periodHours !== 1 && periodHours !== 2)
        return null;
    if (typeof name !== "string" || !name.trim() || name.trim().length > 100 || typeof url !== "string" || url.length > 2048)
        return null;
    try {
        const parsed = new URL(url.trim());
        if (!["https:", "http:"].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password)
            return null;
        const normalized = parsed.toString();
        if (normalized.length > 2048)
            return null;
        return { name: name.trim(), url: normalized, periodHours: periodHours };
    }
    catch {
        return null;
    }
}
sitesRouter.get("/", async (_req, res) => {
    const result = await pool.query("SELECT s.id, s.name, s.url, s.period_hours, s.game_text, s.next_run_at, s.created_at, s.updated_at, (SELECT count(*)::int FROM site_accounts a WHERE a.site_id = s.id) AS account_count FROM sites s WHERE owner_id = $1 ORDER BY created_at DESC", [res.locals.user.id]);
    res.json({ sites: result.rows });
});
sitesRouter.post("/", async (req, res) => {
    const site = parseSite(req.body);
    if (!site) {
        res.status(400).json({ message: "Enter a site name (1-100 characters) and a valid HTTP or HTTPS URL without embedded credentials" });
        return;
    }
    try {
        const result = await pool.query("INSERT INTO sites (id, owner_id, name, url, period_hours, next_run_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *", [randomUUID(), res.locals.user.id, site.name, site.url, site.periodHours ?? null, site.periodHours ? nextPeriodTime(new Date(), site.periodHours) : null]);
        res.status(201).json({ site: result.rows[0] });
    }
    catch (error) {
        if (error.code === "23505") {
            res.status(409).json({ message: "This URL is already in your sites" });
            return;
        }
        throw error;
    }
});
sitesRouter.delete("/game-history", async (_req, res) => {
    const sites = await pool.query("SELECT id FROM sites WHERE owner_id=$1", [res.locals.user.id]);
    const ids = sites.rows.map(site => String(site.id));
    if (ids.some(id => gameRuns.get(id)?.running)) {
        res.status(409).json({ message: "Wait for automation to finish before deleting history." });
        return;
    }
    for (const id of ids)
        gameRuns.delete(id);
    res.json({ message: "All Game Play automation history deleted." });
});
sitesRouter.use("/:id", (req, res, next) => {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(String(req.params.id))) {
        res.status(400).json({ message: "Invalid site ID" });
        return;
    }
    next();
});
sitesRouter.put("/:id/game-text", async (req, res) => {
    const text = req.body?.text;
    if (typeof text !== "string" || text.length > 10000 || text.includes("\u0000")) {
        res.status(400).json({ message: "Enter text up to 10,000 characters." });
        return;
    }
    const result = await pool.query("UPDATE sites SET game_text=$1, updated_at=now() WHERE id=$2 AND owner_id=$3 RETURNING game_text", [text, req.params.id, res.locals.user.id]);
    if (!result.rowCount) {
        res.status(404).json({ message: "Site not found" });
        return;
    }
    res.json({ text: result.rows[0].game_text });
});
const gameRuns = new Map();
sitesRouter.get("/:id/game-status", async (req, res) => {
    const site = await pool.query("SELECT id FROM sites WHERE id=$1 AND owner_id=$2", [req.params.id, res.locals.user.id]);
    if (!site.rowCount) {
        res.status(404).json({ message: "Site not found" });
        return;
    }
    res.json(gameRuns.get(String(req.params.id)) ?? { running: false, message: "Ready", results: [] });
});
sitesRouter.delete("/:id/game-history", async (req, res) => {
    const site = await pool.query("SELECT id FROM sites WHERE id=$1 AND owner_id=$2", [req.params.id, res.locals.user.id]);
    if (!site.rowCount) {
        res.status(404).json({ message: "Site not found" });
        return;
    }
    const id = String(req.params.id);
    if (gameRuns.get(id)?.running) {
        res.status(409).json({ message: "Wait for automation to finish before deleting history." });
        return;
    }
    gameRuns.delete(id);
    res.json({ message: "Site automation history deleted." });
});
sitesRouter.post("/:id/game-start", async (req, res) => {
    const id = String(req.params.id);
    const ownerId = res.locals.user.id;
    const site = await pool.query("SELECT game_text FROM sites WHERE id=$1 AND owner_id=$2", [id, ownerId]);
    if (!site.rowCount) {
        res.status(404).json({ message: "Site not found" });
        return;
    }
    const text = site.rows[0].game_text;
    if (!text.trim()) {
        res.status(400).json({ message: "Save automation text first." });
        return;
    }
    if (gameRuns.get(id)?.running) {
        res.status(409).json({ message: "Automation is already running for this site." });
        return;
    }
    const run = { running: true, message: "Opening site accounts...", results: [] };
    gameRuns.set(id, run);
    // Respond immediately: browser actions can outlast the frontend proxy timeout.
    res.status(202).json(run);
    void (async () => {
        try {
            const accounts = await pool.query("SELECT a.*, s.owner_id, s.name AS site_name, s.url AS site_url FROM site_accounts a JOIN sites s ON s.id=a.site_id WHERE s.id=$1 AND s.owner_id=$2 ORDER BY a.created_at", [id, ownerId]);
            for (const account of accounts.rows) {
                if (isBrowserOpen(account.id)) {
                    run.results.push({ account: account.username, success: false, message: "Account is already open. Close its browser first." });
                    continue;
                }
                let opened = false;
                try {
                    const session = await openBrowser(account, { gameStart: true, automationRun: true });
                    opened = true;
                    run.message = `Opening ${account.username}...`;
                    await session.automationTask;
                    if (session.navigationError || session.domainBlocked)
                        throw new Error(session.navigationError ?? "Navigation blocked.");
                    const result = await startReflexGame(session.page, account.site_url, text, {
                        onProgress: message => { run.message = message; session.gameStatus = message; },
                    });
                    run.message = "Saving session and closing browser...";
                    await closeBrowser(account.id);
                    opened = false;
                    run.results.push({ account: account.username, success: true, message: `${result.message} Session saved and browser closed.` });
                }
                catch (error) {
                    let message = error instanceof Error ? error.message : "Automation failed.";
                    if (opened) {
                        try {
                            await closeBrowser(account.id);
                        }
                        catch {
                            message += " Session could not be saved and closed; retry Save & close.";
                        }
                    }
                    run.results.push({ account: account.username, success: false, message });
                }
            }
            run.message = `Finished: ${run.results.filter(result => result.success).length}/${run.results.length} accounts completed.`;
        }
        catch (error) {
            console.error("Game automation failed:", error);
            run.message = "Could not load accounts. Check the server connection and retry.";
        }
        finally {
            run.running = false;
        }
    })();
});
sitesRouter.patch("/:id", async (req, res) => {
    const site = parseSite(req.body);
    if (!site) {
        res.status(400).json({ message: "Enter a site name (1-100 characters) and a valid HTTP or HTTPS URL without embedded credentials" });
        return;
    }
    try {
        const result = await pool.query("UPDATE sites SET name = $1, url = $2, updated_at = now(), next_run_at = CASE WHEN $5::boolean AND period_hours IS DISTINCT FROM $6::smallint THEN $7::timestamptz ELSE next_run_at END, period_hours = CASE WHEN $5::boolean THEN $6::smallint ELSE period_hours END WHERE id = $3 AND owner_id = $4 RETURNING *", [site.name, site.url, req.params.id, res.locals.user.id, site.periodHours !== undefined, site.periodHours ?? null, site.periodHours ? nextPeriodTime(new Date(), site.periodHours) : null]);
        if (!result.rows[0]) {
            res.status(404).json({ message: "Site not found" });
            return;
        }
        res.json({ site: result.rows[0] });
    }
    catch (error) {
        if (error.code === "23505") {
            res.status(409).json({ message: "This URL is already in your sites" });
            return;
        }
        throw error;
    }
});
sitesRouter.use("/:id/accounts", accountsForSiteRouter);
sitesRouter.delete("/:id", async (req, res) => {
    const accounts = await pool.query("SELECT a.id FROM site_accounts a JOIN sites s ON s.id = a.site_id WHERE s.id = $1 AND s.owner_id = $2", [req.params.id, res.locals.user.id]);
    const result = await pool.query("DELETE FROM sites WHERE id = $1 AND owner_id = $2 RETURNING id", [req.params.id, res.locals.user.id]);
    if (!result.rowCount) {
        res.status(404).json({ message: "Site not found" });
        return;
    }
    await removeBrowserAccounts(accounts.rows.map(row => row.id));
    res.json({ message: "Site permanently deleted" });
});
