import { issueStreamTicket } from "../browser/stream-ticket.js";
import { randomUUID } from "node:crypto";
import { Router } from "express";
import { pool } from "../config/database.js";
import { requireAuth, type User } from "../middleware/auth.js";
import { encryptAccountPassword, decryptAccountPassword, publicSiteAccount, validSitePassword } from "../utils/site-credentials.js";
import { closeBrowser, isBrowserOpen, openBrowser, removeBrowserAccounts, snapshot, getRunningSession, getAutomationCompletion, type BrowserAccount } from "../browser/manager.js";

import { deleteState, loadState } from "../browser/storage.js";
import { startReflexGame } from "../browser/reflex-game.js";

export const siteAccountsRouter = Router();
siteAccountsRouter.use(requireAuth, (_req, res, next) => {
  if ((res.locals.user as User).role !== "admin") { res.status(403).json({ message: "Only admins can manage site accounts" }); return; }
  next();
});

siteAccountsRouter.use("/:id", async (req, res, next) => {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(String((req.params as { id: string }).id))) { res.status(400).json({ message: "Invalid account ID" }); return; }
  const result = await pool.query<BrowserAccount>("SELECT a.*, s.owner_id, s.name AS site_name, s.url AS site_url FROM site_accounts a JOIN sites s ON s.id = a.site_id WHERE a.id = $1 AND s.owner_id = $2", [(req.params as { id: string }).id, (res.locals.user as User).id]);
  if (!result.rows[0]) { res.status(404).json({ message: "Site account not found" }); return; }
  res.locals.browserAccount = result.rows[0]; next();
});

siteAccountsRouter.get("/:id", (_req, res) => {
  const account = res.locals.browserAccount as BrowserAccount;
  res.json({ account: { ...publicSiteAccount(account), is_open: isBrowserOpen(account.id) }, completion: getAutomationCompletion(account.id) });
});
siteAccountsRouter.post("/:id/stream-ticket", (_req, res) => {
  const account = res.locals.browserAccount as BrowserAccount;
  const ticket = issueStreamTicket((res.locals.user as User).id, res.locals.sessionId as string, account.id);
  res.json({ ticket });
});
siteAccountsRouter.get("/:id/credentials", (_req, res) => {
  const account = res.locals.browserAccount as BrowserAccount;
  try { res.json({ username: account.username, password: decryptAccountPassword(account.id, account.password_encrypted) }); }
  catch (error) { res.status(503).json({ message: (error as Error).message }); }
});
siteAccountsRouter.patch("/:id", async (req, res) => {
  const account = res.locals.browserAccount as BrowserAccount;
  const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
  if (!username || username.length > 160 || /[\x00-\x1f\x7f]/.test(username)) { res.status(400).json({ message: "Enter a username between 1 and 160 characters" }); return; }
  if (req.body.password !== undefined && !validSitePassword(req.body.password)) { res.status(400).json({ message: "Password must be text up to 1024 characters without null characters" }); return; }
  const session = await getRunningSession(account.id);
  if (session?.automationRun) { res.status(409).json({ message: "Stop automation before editing this account." }); return; }
  try {
    const encrypted = req.body.password ? encryptAccountPassword(account.id, req.body.password) : null;
    const result = await pool.query("UPDATE site_accounts SET username=$1, password_encrypted=CASE WHEN $2::text IS NULL THEN password_encrypted ELSE $2 END WHERE id=$3 RETURNING *", [username, encrypted, account.id]);
    if (!result.rowCount) { res.status(404).json({ message: "Site account not found" }); return; }
    if (session) session.account.username = username;
    res.json({ account: { ...publicSiteAccount(result.rows[0]), is_open: isBrowserOpen(account.id) } });
  } catch (error) {
    if ((error as { code?: string }).code === "23505") { res.status(409).json({ message: "This username is already added to this site" }); return; }
    if ((error as { status?: number }).status === 503) { res.status(503).json({ message: (error as Error).message }); return; }
    throw error;
  }
});
siteAccountsRouter.post("/:id/reset-session", async (_req, res) => {
  const account = res.locals.browserAccount as BrowserAccount;
  if (isBrowserOpen(account.id)) { res.status(409).json({ message: "Close this account's browser before resetting its saved session." }); return; }
  try {
    await loadState(account.id);
    res.status(409).json({ message: "This account has no unreadable saved session to reset." }); return;
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith("Saved browser session could not be decrypted.")) throw error;
  }
  await deleteState(account.id);
  await pool.query("UPDATE site_accounts SET last_saved_at=NULL, login_required=TRUE WHERE id=$1", [account.id]);
  res.json({ message: "Unreadable saved session reset. Sign in again, then Save & close." });
});

siteAccountsRouter.post("/:id/open", async (req, res) => {
  const account = res.locals.browserAccount as BrowserAccount;
  const previewOnly = req.body?.previewOnly === true;
  const gameStart = !previewOnly && req.body?.gameStart === true;
  try {
    const session = await openBrowser(account, { manualLogin: !previewOnly && !gameStart && req.body?.manualLogin === true, gameStart, previewOnly });
    if (gameStart || previewOnly) session.gameStatus ??= "Waiting for specialBox...";
    else session.gameStatus = undefined;
  }
  catch (error) {
    if ((error as { status?: number }).status) { res.status((error as { status: number }).status).json({ message: (error as Error).message }); return; }
    console.error("Browser launch failed:", (error as Error).message);
    res.status(503).json({ message: "Browser could not start. Install the server Chromium browser and check available memory." }); return;
  }
  res.json({ message: "Browser ready", accountId: account.id });
});
siteAccountsRouter.post("/:id/game-start", async (_req, res) => {
  const account = res.locals.browserAccount as BrowserAccount;
  const session = await getRunningSession(account.id);
  if (!session || session.closing || session.automationRun || (!session.gameStart && !session.previewOnly)) { res.status(409).json({ message: "Use Open site before starting the specialBox click" }); return; }
  try {
    await session.automationTask;
    if (session.domainBlocked || session.navigationError) throw Object.assign(new Error(session.navigationError ?? "Site navigation was blocked."), { status: 409 });
    const result = await startReflexGame(session.page, account.site_url);
    session.gameStatus = result.message;
    res.json(result);
  }
  catch (error) {
    session.gameStatus = (error as { status?: number }).status ? (error as Error).message : "specialBox was not available or could not be clicked.";
    res.status((error as { status?: number }).status ?? 409).json({ message: session.gameStatus });
  }
});
siteAccountsRouter.post("/:id/save", async (_req, res) => {
  const session = await getRunningSession((res.locals.browserAccount as BrowserAccount).id);
  if (!session) { res.status(409).json({ message: "Open this browser before saving" }); return; }
  if (session.automationRun) { res.status(409).json({ message: "Stop automation before controlling this browser." }); return; }
  await snapshot(session, true); res.json({ message: "Session saved" });
});
siteAccountsRouter.post("/:id/close", async (_req, res) => {
  const session = await getRunningSession((res.locals.browserAccount as BrowserAccount).id);
  if (session?.automationRun) { res.status(409).json({ message: "Stop automation before controlling this browser." }); return; }
  await closeBrowser((res.locals.browserAccount as BrowserAccount).id);
  res.json({ message: "Browser saved and closed" });
});
siteAccountsRouter.delete("/:id", async (_req, res) => {
  const id = (res.locals.browserAccount as BrowserAccount).id;
  await pool.query("DELETE FROM site_accounts WHERE id = $1", [id]);
  await removeBrowserAccounts([id]);
  res.json({ message: "Account and saved browser session deleted" });
});

// Mounted after the site's ownership middleware; only the owning admin reaches these routes.
export const accountsForSiteRouter = Router({ mergeParams: true });
accountsForSiteRouter.use(async (req, res, next) => {
  const site = await pool.query("SELECT id FROM sites WHERE id = $1 AND owner_id = $2", [(req.params as { id: string }).id, (res.locals.user as User).id]);
  if (!site.rowCount) { res.status(404).json({ message: "Site not found" }); return; }
  next();
});
accountsForSiteRouter.get("/", async (req, res) => {
  const result = await pool.query("SELECT * FROM site_accounts WHERE site_id = $1 ORDER BY created_at", [(req.params as { id: string }).id]);
  res.json({ accounts: result.rows.map(account => ({ ...publicSiteAccount(account), is_open: isBrowserOpen(account.id) })) });
});
accountsForSiteRouter.post("/", async (req, res) => {
  const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
  if (!username || username.length > 160 || /[\x00-\x1f\x7f]/.test(username)) { res.status(400).json({ message: "Enter a username between 1 and 160 characters" }); return; }
  if (req.body.password !== undefined && !validSitePassword(req.body.password)) { res.status(400).json({ message: "Password must be text up to 1024 characters without null characters" }); return; }
  try {
    const id = randomUUID();
    const encrypted = req.body.password ? encryptAccountPassword(id, req.body.password) : null;
    const result = await pool.query("INSERT INTO site_accounts (id, site_id, username, password_encrypted) VALUES ($1, $2, $3, $4) RETURNING *", [id, (req.params as { id: string }).id, username, encrypted]);
    res.status(201).json({ account: { ...publicSiteAccount(result.rows[0]), is_open: false } });
  } catch (error) {
    if ((error as { code?: string }).code === "23505") { res.status(409).json({ message: "This username is already added to this site" }); return; }
    if ((error as { status?: number }).status === 503) { res.status(503).json({ message: (error as Error).message }); return; }
    throw error;
  }
});
