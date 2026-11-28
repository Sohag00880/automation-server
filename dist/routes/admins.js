import { randomUUID } from "node:crypto";
import { Router } from "express";
import { pool } from "../config/database.js";
import { requireAuth, requireSuperadmin } from "../middleware/auth.js";
import { hashPassword, normalizeUsername, validPassword } from "../utils/password.js";
import { removeBrowserAccounts } from "../browser/manager.js";
export const adminsRouter = Router();
adminsRouter.use(requireAuth, requireSuperadmin);
adminsRouter.get("/", async (_req, res) => {
    const result = await pool.query("SELECT id, username, role, created_at FROM users WHERE role = 'admin' ORDER BY created_at DESC");
    res.json({ admins: result.rows });
});
adminsRouter.post("/", async (req, res) => {
    const username = normalizeUsername(req.body?.username);
    const password = req.body?.password;
    if (!username) {
        res.status(400).json({ message: "Username must be 3-40 characters: letters, numbers, underscore, dot or hyphen" });
        return;
    }
    if (!validPassword(password)) {
        res.status(400).json({ message: "Password must be 8-128 characters" });
        return;
    }
    if (req.body.role !== undefined && req.body.role !== "admin") {
        res.status(400).json({ message: "Only admin accounts can be created here" });
        return;
    }
    try {
        const result = await pool.query("INSERT INTO users (id, username, password_hash, role) VALUES ($1, $2, $3, 'admin') RETURNING id, username, role, created_at", [randomUUID(), username, await hashPassword(password)]);
        res.status(201).json({ admin: result.rows[0] });
    }
    catch (error) {
        if (error.code === "23505") {
            res.status(409).json({ message: "Username already exists" });
            return;
        }
        throw error;
    }
});
adminsRouter.delete("/:id", async (req, res) => {
    const id = req.params.id;
    if (typeof id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) {
        res.status(400).json({ message: "Invalid account ID" });
        return;
    }
    const accounts = await pool.query("SELECT a.id FROM site_accounts a JOIN sites s ON s.id = a.site_id WHERE s.owner_id = $1", [id]);
    const result = await pool.query("DELETE FROM users WHERE id = $1 AND role = 'admin' RETURNING id", [id]);
    if (!result.rowCount) {
        res.status(404).json({ message: "Admin not found or cannot be deleted" });
        return;
    }
    await removeBrowserAccounts(accounts.rows.map(row => row.id));
    res.json({ message: "Admin permanently deleted" });
});
