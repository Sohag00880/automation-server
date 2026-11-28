import { Router } from "express";
import { pool } from "../config/database.js";
import { requireAuth } from "../middleware/auth.js";
export const depositLimitsRouter = Router();
depositLimitsRouter.use(requireAuth, (_req, res, next) => {
    if (res.locals.user.role !== "admin") {
        res.status(403).json({ message: "Only admins can manage deposit limits" });
        return;
    }
    next();
});
// Compute from the current ledger, so adding, editing or deleting a deposit is reflected immediately.
export const expiredDepositsQuery = `WITH latest AS (
  SELECT a.id AS account_id,a.username,s.id AS site_id,s.name AS site_name,MAX(l.entry_date) AS deposit_date
  FROM deposit_limit_sites d JOIN sites s ON s.id=d.site_id JOIN site_accounts a ON a.site_id=s.id
  JOIN account_ledger l ON l.account_id=a.id AND l.kind='deposit'
  WHERE s.owner_id=$1 AND l.entry_date <= ($2::timestamptz AT TIME ZONE 'Asia/Dhaka')::date
  GROUP BY a.id,a.username,s.id,s.name
), expiry AS (
  SELECT *, ((deposit_date+7)::timestamp AT TIME ZONE 'Asia/Dhaka') AS expires_at FROM latest
)
SELECT account_id,username,site_id,site_name,to_char(deposit_date,'YYYY-MM-DD') AS deposit_date,expires_at
FROM expiry WHERE expires_at <= $2::timestamptz ORDER BY expires_at,site_name,username,account_id`;
depositLimitsRouter.get("/", async (_req, res) => {
    const owner = res.locals.user.id;
    const now = new Date();
    const [sites, expired] = await Promise.all([
        pool.query("SELECT s.id,s.name,s.url,COUNT(a.id)::int AS account_count FROM deposit_limit_sites d JOIN sites s ON s.id=d.site_id LEFT JOIN site_accounts a ON a.site_id=s.id WHERE s.owner_id=$1 GROUP BY s.id ORDER BY s.name,s.id", [owner]),
        pool.query(expiredDepositsQuery, [owner, now]),
    ]);
    res.json({ sites: sites.rows, expired: expired.rows, checked_at: now.toISOString() });
});
depositLimitsRouter.put("/:siteId", async (req, res) => {
    if (!validId(req.params.siteId)) {
        res.status(400).json({ message: "Invalid site ID" });
        return;
    }
    const result = await pool.query("INSERT INTO deposit_limit_sites(site_id) SELECT id FROM sites WHERE id=$1 AND owner_id=$2 ON CONFLICT(site_id) DO UPDATE SET site_id=EXCLUDED.site_id RETURNING site_id", [req.params.siteId, res.locals.user.id]);
    if (!result.rowCount) {
        res.status(404).json({ message: "Site not found" });
        return;
    }
    res.json({ selected: true });
});
depositLimitsRouter.delete("/:siteId", async (req, res) => {
    if (!validId(req.params.siteId)) {
        res.status(400).json({ message: "Invalid site ID" });
        return;
    }
    const result = await pool.query("DELETE FROM deposit_limit_sites d USING sites s WHERE d.site_id=s.id AND s.id=$1 AND s.owner_id=$2 RETURNING d.site_id", [req.params.siteId, res.locals.user.id]);
    if (!result.rowCount) {
        res.status(404).json({ message: "Selected site not found" });
        return;
    }
    res.json({ removed: true });
});
function validId(value) { return typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value); }
