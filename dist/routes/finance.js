import { randomUUID } from "node:crypto";
import { Router } from "express";
import { pool } from "../config/database.js";
import { requireAuth } from "../middleware/auth.js";
export const financeRouter = Router();
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
financeRouter.use(requireAuth, (_req, res, next) => {
    if (res.locals.user.role !== "admin") {
        res.status(403).json({ message: "Only admins can manage accounting" });
        return;
    }
    next();
});
financeRouter.use("/:scope/:id", async (req, res, next) => {
    const { scope, id } = req.params;
    if (!["accounts", "sites"].includes(scope) || !uuid.test(id)) {
        res.status(400).json({ message: "Invalid accounting scope" });
        return;
    }
    const result = await pool.query(scope === "accounts"
        ? "SELECT a.id,a.username AS name,s.id AS site_id,s.name AS site_name FROM site_accounts a JOIN sites s ON s.id=a.site_id WHERE a.id=$1 AND s.owner_id=$2"
        : "SELECT id,name,id AS site_id,name AS site_name FROM sites WHERE id=$1 AND owner_id=$2", [id, res.locals.user.id]);
    if (!result.rowCount) {
        res.status(404).json({ message: "Accounting workspace not found" });
        return;
    }
    res.locals.scope = scope;
    res.locals.target = result.rows[0];
    next();
});
function monthRange(value) {
    if (typeof value !== "string" || !/^(20\d{2})-(0[1-9]|1[0-2])$/.test(value))
        return null;
    const [year, month] = value.split("-").map(Number);
    return [`${value}-01`, `${month === 12 ? year + 1 : year}-${String(month === 12 ? 1 : month + 1).padStart(2, "0")}-01`];
}
const totals = "COALESCE(SUM(l.amount) FILTER (WHERE l.kind='deposit'),0)::text AS deposit, COALESCE(SUM(l.amount) FILTER (WHERE l.kind='withdrawal'),0)::text AS withdrawal, (COALESCE(SUM(l.amount) FILTER (WHERE l.kind='withdrawal'),0)-COALESCE(SUM(l.amount) FILTER (WHERE l.kind='deposit'),0))::text AS income";
financeRouter.get("/:scope/:id", async (req, res) => {
    const range = monthRange(req.query.month);
    if (!range) {
        res.status(400).json({ message: "Select a valid month (2000–2099)" });
        return;
    }
    const accountScope = res.locals.scope === "accounts";
    const params = [res.locals.target.id, ...range, res.locals.user.id];
    const filter = `${accountScope ? "a.id" : "a.site_id"}=$1 AND s.owner_id=$4`;
    // One SQL snapshot keeps totals, records and account breakdown consistent.
    const result = await pool.query(`WITH selected AS (
    SELECT a.id,a.username FROM site_accounts a JOIN sites s ON s.id=a.site_id WHERE ${filter}
  ), records AS (
    SELECT l.*,a.username FROM account_ledger l JOIN selected a ON a.id=l.account_id WHERE l.entry_date >= $2::date AND l.entry_date < $3::date
  ) SELECT (SELECT row_to_json(t) FROM (SELECT ${totals} FROM records l) t) AS totals,
    (SELECT COALESCE(json_agg(t ORDER BY t.username,t.id),'[]'::json) FROM (SELECT a.id,a.username,${totals} FROM selected a LEFT JOIN records l ON l.account_id=a.id GROUP BY a.id,a.username) t) AS accounts,
    (SELECT COUNT(*)::int FROM records) AS count,
    (SELECT COALESCE(json_agg(t ORDER BY t.entry_date DESC,t.created_at DESC,t.id),'[]'::json) FROM
      (SELECT id,account_id,username,kind,amount::text,to_char(entry_date,'YYYY-MM-DD') AS entry_date,note,created_at FROM records ORDER BY entry_date DESC,created_at DESC,id LIMIT 50 OFFSET $5) t) AS entries`, [...params, (Math.max(1, Math.min(100000, Number(req.query.page) || 1)) - 1 | 0) * 50]);
    res.json({ target: res.locals.target, ...result.rows[0] });
});
financeRouter.delete("/:scope/:id", async (req, res) => {
    const range = monthRange(req.query.month);
    if (!range) {
        res.status(400).json({ message: "Select a valid month" });
        return;
    }
    const result = await pool.query(`DELETE FROM account_ledger l USING site_accounts a,sites s WHERE l.account_id=a.id AND s.id=a.site_id AND s.owner_id=$4 AND ${res.locals.scope === "accounts" ? "a.id" : "a.site_id"}=$1 AND l.entry_date >= $2::date AND l.entry_date < $3::date`, [res.locals.target.id, ...range, res.locals.user.id]);
    res.json({ deleted: result.rowCount });
});
financeRouter.post("/accounts/:id/entries", saveEntry);
financeRouter.patch("/accounts/:id/entries/:entryId", saveEntry);
async function saveEntry(req, res) {
    const { kind, amount, entry_date, note = "" } = req.body ?? {};
    const dateValid = typeof entry_date === "string" && /^20\d{2}-(0[1-9]|1[0-2])-\d{2}$/.test(entry_date) && !Number.isNaN(Date.parse(entry_date)) && new Date(`${entry_date}T00:00:00Z`).toISOString().slice(0, 10) === entry_date;
    if (!["deposit", "withdrawal"].includes(kind) || typeof amount !== "string" || !/^\d{1,12}(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0 || !dateValid || typeof note !== "string" || note.length > 500 || /\x00/.test(note)) {
        res.status(400).json({ message: "Enter a positive amount, valid date and a note up to 500 characters" });
        return;
    }
    const entryId = req.params.entryId;
    if (entryId && !uuid.test(String(entryId))) {
        res.status(400).json({ message: "Invalid entry ID" });
        return;
    }
    const values = [res.locals.target.id, kind, amount, entry_date, note.trim(), entryId || randomUUID(), res.locals.user.id];
    const result = await pool.query(entryId
        ? "UPDATE account_ledger l SET kind=$2,amount=$3,entry_date=$4,note=$5 FROM site_accounts a,sites s WHERE l.id=$6 AND l.account_id=$1 AND a.id=l.account_id AND s.id=a.site_id AND s.owner_id=$7 RETURNING l.id"
        : "INSERT INTO account_ledger(id,account_id,kind,amount,entry_date,note) SELECT $6,a.id,$2,$3::numeric,$4::date,$5 FROM site_accounts a JOIN sites s ON s.id=a.site_id WHERE a.id=$1 AND s.owner_id=$7 RETURNING id", values);
    if (!result.rowCount) {
        res.status(404).json({ message: "Entry or account not found" });
        return;
    }
    res.status(entryId ? 200 : 201).json({ id: result.rows[0].id });
}
financeRouter.delete("/accounts/:id/entries/:entryId", async (req, res) => {
    if (!uuid.test(String(req.params.entryId))) {
        res.status(400).json({ message: "Invalid entry ID" });
        return;
    }
    const result = await pool.query("DELETE FROM account_ledger l USING site_accounts a,sites s WHERE l.id=$1 AND l.account_id=$2 AND a.id=l.account_id AND s.id=a.site_id AND s.owner_id=$3", [req.params.entryId, res.locals.target.id, res.locals.user.id]);
    if (!result.rowCount) {
        res.status(404).json({ message: "Entry not found" });
        return;
    }
    res.json({ deleted: 1 });
});
