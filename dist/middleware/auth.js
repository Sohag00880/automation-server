import { verifyAccessToken } from "../utils/jwt.js";
import { pool } from "../config/database.js";
export async function authenticateSession(req) {
    const token = req.headers.cookie?.split(";").map(part => part.trim()).find(part => part.startsWith("session="))?.slice(8);
    if (!token)
        return null;
    let claims;
    try {
        claims = verifyAccessToken(token);
    }
    catch {
        return null;
    }
    return authenticateStoredSession(claims.userId, claims.sessionId);
}
export async function authenticateStoredSession(userId, sessionId) {
    const result = await pool.query("SELECT u.id, u.username, u.role, u.created_at FROM users u JOIN auth_sessions s ON s.user_id = u.id WHERE u.id = $1 AND s.id = $2 AND s.expires_at > now()", [userId, sessionId]);
    return result.rows[0] ? { user: result.rows[0], sessionId } : null;
}
export const requireAuth = async (req, res, next) => {
    const auth = await authenticateSession(req);
    if (!auth) {
        res.status(401).json({ message: "Authentication required or session expired" });
        return;
    }
    res.locals.user = auth.user;
    res.locals.sessionId = auth.sessionId;
    next();
};
export const requireSuperadmin = (_req, res, next) => {
    if (res.locals.user.role !== "superadmin") {
        res.status(403).json({ message: "Superadmin access required" });
        return;
    }
    next();
};
