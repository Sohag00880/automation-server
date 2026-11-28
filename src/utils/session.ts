import { randomUUID } from "node:crypto";
import type { Response, CookieOptions } from "express";
import { pool } from "../config/database.js";
import { env } from "../config/env.js";
import { signAccessToken } from "./jwt.js";

export const cookieOptions: CookieOptions = { httpOnly: true, secure: env.nodeEnv === "production", sameSite: "lax", path: "/api" };

export async function issueSession(res: Response, userId: string, passwordHash: string): Promise<boolean> {
  const id = randomUUID();
  const token = signAccessToken(userId, id);
  await pool.query("DELETE FROM auth_sessions WHERE expires_at <= now()");
  const result = await pool.query("INSERT INTO auth_sessions (id, user_id, expires_at) SELECT $1, id, now() + interval '1 hour' FROM users WHERE id = $2 AND password_hash = $3 FOR UPDATE", [id, userId, passwordHash]);
  if (!result.rowCount) return false;
  res.cookie("session", token, { ...cookieOptions, maxAge: 3600000 });
  return true;
}
