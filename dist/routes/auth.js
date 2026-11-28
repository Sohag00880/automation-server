import { Router } from "express";
import { pool } from "../config/database.js";
import { requireAuth } from "../middleware/auth.js";
import { loginLimit } from "../middleware/login-limit.js";
import { checkPassword, hashPassword, normalizeUsername, validPassword } from "../utils/password.js";
import { cookieOptions, issueSession } from "../utils/session.js";
export const authRouter = Router();
let dummyHash;
authRouter.post("/login", loginLimit, async (req, res) => {
    const username = normalizeUsername(req.body?.username);
    const password = req.body?.password;
    if (!username || !validPassword(password)) {
        res.status(401).json({ message: "Invalid username or password" });
        return;
    }
    const result = await pool.query("SELECT * FROM users WHERE username = $1", [username]);
    const user = result.rows[0];
    dummyHash ??= hashPassword("dummy-password-for-timing-only");
    const valid = await checkPassword(password, user?.password_hash ?? await dummyHash);
    if (!user || !valid) {
        res.status(401).json({ message: "Invalid username or password" });
        return;
    }
    if (!await issueSession(res, user.id, user.password_hash)) {
        res.status(401).json({ message: "Account changed. Please log in again." });
        return;
    }
    res.json({ user: { id: user.id, username: user.username, role: user.role, created_at: user.created_at } });
});
authRouter.get("/me", requireAuth, (_req, res) => { res.json({ user: res.locals.user }); });
authRouter.post("/change-username", requireAuth, async (req, res) => {
    const username = normalizeUsername(req.body?.username);
    if (!username) {
        res.status(400).json({ message: "Username must be 3-40 characters: letters, numbers, underscore, dot or hyphen" });
        return;
    }
    try {
        const result = await pool.query("UPDATE users SET username = $1 WHERE id = $2 RETURNING id, username, role, created_at", [username, res.locals.user.id]);
        if (!result.rows[0]) {
            res.status(401).json({ message: "Account no longer exists" });
            return;
        }
        res.json({ user: result.rows[0], message: "Username updated. Use your new username the next time you sign in." });
    }
    catch (error) {
        // The database UNIQUE constraint also protects simultaneous requests.
        if (error.code === "23505") {
            res.status(409).json({ message: "This username is already taken. Please choose another." });
            return;
        }
        throw error;
    }
});
authRouter.post("/logout", requireAuth, async (_req, res) => {
    await pool.query("DELETE FROM auth_sessions WHERE id = $1", [res.locals.sessionId]);
    res.clearCookie("session", cookieOptions);
    res.json({ message: "Logged out" });
});
authRouter.post("/change-password", loginLimit, requireAuth, async (req, res) => {
    const { currentPassword, newPassword } = req.body ?? {};
    if (!validPassword(currentPassword) || !validPassword(newPassword)) {
        res.status(400).json({ message: "Passwords must be 8-128 characters" });
        return;
    }
    if (currentPassword === newPassword) {
        res.status(400).json({ message: "Choose a different new password" });
        return;
    }
    const user = res.locals.user;
    const result = await pool.query("SELECT password_hash FROM users WHERE id = $1", [user.id]);
    const previousHash = result.rows[0]?.password_hash;
    if (!previousHash || !await checkPassword(currentPassword, previousHash)) {
        res.status(400).json({ message: "Current password is incorrect" });
        return;
    }
    const newHash = await hashPassword(newPassword);
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        const update = await client.query("UPDATE users SET password_hash = $1 WHERE id = $2 AND password_hash = $3", [newHash, user.id, previousHash]);
        if (!update.rowCount) {
            await client.query("ROLLBACK");
            res.status(409).json({ message: "Account changed. Please log in again." });
            return;
        }
        await client.query("DELETE FROM auth_sessions WHERE user_id = $1", [user.id]);
        await client.query("COMMIT");
    }
    catch (error) {
        await client.query("ROLLBACK");
        throw error;
    }
    finally {
        client.release();
    }
    if (!await issueSession(res, user.id, newHash)) {
        res.status(401).json({ message: "Account changed. Please log in again." });
        return;
    }
    res.json({ message: "Password changed. Other sessions have been signed out." });
});
