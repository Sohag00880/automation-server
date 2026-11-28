import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { automationRunner } from "../automation/service.js";
import { periodScheduler } from "../automation/period-scheduler.js";
import { pool } from "../config/database.js";
import { deleteHistory } from "../automation/history.js";
export const automationRouter = Router();
automationRouter.use(requireAuth, (_req, res, next) => {
    if (res.locals.user.role !== "admin") {
        res.status(403).json({ message: "Only admins can run automation" });
        return;
    }
    next();
});
function pageNumber(value) {
    return typeof value === "string" && /^[1-9]\d{0,5}$/.test(value) ? Number(value) : value === undefined ? 1 : null;
}
automationRouter.get("/history", async (req, res) => {
    const page = pageNumber(req.query.page);
    if (!page) {
        res.status(400).json({ message: "Invalid page" });
        return;
    }
    const ownerId = res.locals.user.id;
    const records = await pool.query("SELECT * FROM automation_runs WHERE owner_id = $1 ORDER BY started_at DESC, id DESC LIMIT 20 OFFSET $2", [ownerId, (page - 1) * 20]);
    const count = await pool.query("SELECT count(*)::int AS total FROM automation_runs WHERE owner_id = $1", [ownerId]);
    res.json({ runs: records.rows, total: count.rows[0].total, page, pageSize: 20 });
});
automationRouter.delete("/history", async (_req, res) => {
    const ownerId = res.locals.user.id;
    if (automationRunner.status(ownerId).running) {
        res.status(409).json({ message: "Stop automation before deleting history." });
        return;
    }
    try {
        const deleted = await deleteHistory(ownerId);
        res.json({ message: "All automation history permanently deleted.", deleted });
    }
    catch (error) {
        if (error.status === 409) {
            res.status(409).json({ message: error.message });
            return;
        }
        throw error;
    }
});
automationRouter.use("/history/:id", (req, res, next) => {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(String(req.params.id))) {
        res.status(400).json({ message: "Invalid history ID" });
        return;
    }
    next();
});
automationRouter.get("/history/:id", async (req, res) => {
    const page = pageNumber(req.query.page);
    if (!page) {
        res.status(400).json({ message: "Invalid page" });
        return;
    }
    const ownerId = res.locals.user.id;
    const record = await pool.query("SELECT * FROM automation_runs WHERE id = $1 AND owner_id = $2", [req.params.id, ownerId]);
    if (!record.rowCount) {
        res.status(404).json({ message: "History not found" });
        return;
    }
    const entries = await pool.query("SELECT a.* FROM automation_run_accounts a JOIN automation_runs r ON r.id = a.run_id WHERE r.id = $1 AND r.owner_id = $2 ORDER BY a.position LIMIT 50 OFFSET $3", [req.params.id, ownerId, (page - 1) * 50]);
    res.json({ run: record.rows[0], accounts: entries.rows, total: record.rows[0].processed, page, pageSize: 50 });
});
automationRouter.delete("/history/:id", async (req, res) => {
    const ownerId = res.locals.user.id;
    if (automationRunner.status(ownerId).running) {
        res.status(409).json({ message: "Stop automation before deleting history." });
        return;
    }
    try {
        const deleted = await deleteHistory(ownerId, String(req.params.id));
        if (!deleted) {
            res.status(404).json({ message: "History not found" });
            return;
        }
        res.json({ message: "Automation history permanently deleted." });
    }
    catch (error) {
        if (error.status === 409) {
            res.status(409).json({ message: error.message });
            return;
        }
        throw error;
    }
});
automationRouter.get("/", async (_req, res) => {
    const ownerId = res.locals.user.id;
    res.json({ automation: automationRunner.status(ownerId), schedule: await periodScheduler.status(ownerId) });
});
automationRouter.patch("/", async (req, res) => {
    if (typeof req.body?.enabled !== "boolean") {
        res.status(400).json({ message: "enabled must be true or false" });
        return;
    }
    const ownerId = res.locals.user.id;
    if (req.body.enabled)
        await automationRunner.enable(ownerId, true);
    else
        await periodScheduler.disable(ownerId);
    res.json({ automation: automationRunner.status(ownerId), schedule: await periodScheduler.status(ownerId) });
});
automationRouter.post("/start", async (_req, res) => {
    const ownerId = res.locals.user.id;
    try {
        const schedule = await periodScheduler.status(ownerId);
        if (!automationRunner.status(ownerId).enabled && !schedule.enabled)
            throw Object.assign(new Error("Turn automation on first."), { status: 409 });
        if (automationRunner.status(ownerId).running)
            throw Object.assign(new Error("Automation is already running."), { status: 409 });
        await periodScheduler.disable(ownerId, false);
        await automationRunner.enable(ownerId, true);
        res.status(202).json({ automation: automationRunner.start(ownerId), schedule: await periodScheduler.status(ownerId) });
    }
    catch (error) {
        res.status(error.status ?? 500).json({ message: error.message });
    }
});
automationRouter.post("/period", async (_req, res) => {
    const ownerId = res.locals.user.id;
    try {
        const schedule = await periodScheduler.status(ownerId);
        if (!automationRunner.status(ownerId).enabled && !schedule.enabled)
            throw Object.assign(new Error("Turn automation on first."), { status: 409 });
        const enabledSchedule = await periodScheduler.enable(ownerId);
        res.json({ automation: automationRunner.status(ownerId), schedule: enabledSchedule });
    }
    catch (error) {
        res.status(error.status ?? 500).json({ message: error.message });
    }
});
