import type { RequestHandler } from "express";

const attempts = new Map<string, { count: number; until: number }>();
const cleanup = setInterval(() => {
  for (const [key, value] of attempts) if (value.until <= Date.now()) attempts.delete(key);
}, 60000);
cleanup.unref();

export const loginLimit: RequestHandler = (req, res, next) => {
  const key = req.ip ?? "unknown";
  let entry = attempts.get(key);
  if (!entry || entry.until <= Date.now()) {
    entry = { count: 0, until: Date.now() + 15 * 60000 };
    attempts.set(key, entry);
  }
  if (++entry.count > 20) {
    res.setHeader("Retry-After", Math.ceil((entry.until - Date.now()) / 1000));
    res.status(429).json({ message: "Too many login attempts. Try again later." });
    return;
  }
  next();
};
