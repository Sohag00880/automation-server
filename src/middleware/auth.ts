import type { RequestHandler } from "express";
import { verifyAccessToken } from "../utils/jwt.js";
import { pool } from "../config/database.js";
import type { IncomingMessage } from "node:http";

export type User = { id: string; username: string; role: "superadmin" | "admin"; created_at: string };

export async function authenticateSession(req: IncomingMessage): Promise<{ user: User; sessionId: string } | null> {
  const token = req.headers.cookie?.split(";").map(part => part.trim()).find(part => part.startsWith("session="))?.slice(8);
  if (!token) return null;
  let claims;
  try { claims = verifyAccessToken(token); } catch { return null; }
  return authenticateStoredSession(claims.userId, claims.sessionId);
}

export async function authenticateStoredSession(userId: string, sessionId: string): Promise<{ user: User; sessionId: string } | null> {
  const result = await pool.query<User>(
    "SELECT u.id, u.username, u.role, u.created_at FROM users u JOIN auth_sessions s ON s.user_id = u.id WHERE u.id = $1 AND s.id = $2 AND s.expires_at > now()",
    [userId, sessionId],
  );
  return result.rows[0] ? { user: result.rows[0], sessionId } : null;
}

export const requireAuth: RequestHandler = async (req, res, next) => {
  const auth = await authenticateSession(req);
  if (!auth) { res.status(401).json({ message: "Authentication required or session expired" }); return; }
  res.locals.user = auth.user;
  res.locals.sessionId = auth.sessionId;
  next();
};

export const requireSuperadmin: RequestHandler = (_req, res, next) => {
  if ((res.locals.user as User).role !== "superadmin") { res.status(403).json({ message: "Superadmin access required" }); return; }
  next();
};
