import { chromium } from "playwright-core";
import { pool } from "../config/database.js";
import { loadState, saveState, deleteState } from "./storage.js";
import { allowedBrowserUrl } from "./network.js";
import { hasLoginOption, runContactUsAutomation } from "./contact-us.js";
import { installDomainLock, matchesSiteDomain } from "./domain-lock.js";
let browser;
const sessions = new Map();
const completedAutomations = new Map();
const maxSessions = Math.max(1, Math.min(20, Number(process.env.BROWSER_MAX_SESSIONS) || 4));
async function engine() {
    if (!browser) {
        // Browser children receive OS/runtime settings, never database/JWT/encryption secrets.
        const allowedEnvironment = new Set(["PATH", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "TMPDIR", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PROGRAMFILES", "PROGRAMFILES(X86)", "LANG", "LC_ALL", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "PLAYWRIGHT_BROWSERS_PATH", "CHROME_DEVEL_SANDBOX", "SSL_CERT_FILE", "SSL_CERT_DIR"]);
        const browserEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name, value]) => allowedEnvironment.has(name.toUpperCase()) && value !== undefined));
        browser = chromium.launch({ headless: true, chromiumSandbox: process.platform === "linux", env: browserEnvironment, channel: process.env.BROWSER_CHANNEL || (process.platform === "win32" ? "chrome" : undefined), executablePath: process.env.BROWSER_EXECUTABLE_PATH || undefined });
        browser.catch(() => { browser = undefined; });
        void browser.then(instance => { instance.on("disconnected", () => { browser = undefined; }); }).catch(() => { });
    }
    return browser;
}
export function isBrowserOpen(id) { return sessions.has(id); }
export async function getRunningSession(id) { return sessions.get(id); }
export function getAutomationCompletion(id) {
    const completed = completedAutomations.get(id);
    if (completed && completed.expiresAt > Date.now())
        return completed.result;
    completedAutomations.delete(id);
}
async function saveAndCloseAfterAutomation(session) {
    const outcome = session.automation?.state;
    const summary = outcome === "login-required" ? "Login required. Open this account to sign in manually." : outcome === "not-found" ? "Contact Us was not found after one refresh. Automation ended." : "Automation completed.";
    try {
        await closeBrowser(session.account.id);
        const result = { saved: true, message: `${summary} Session saved and browser closed.`, outcome };
        // A fast run can close before the viewer connects. Keep its result briefly
        // so the authenticated viewer can finish instead of reporting a disconnect.
        completedAutomations.set(session.account.id, { expiresAt: Date.now() + 60000, result });
        return result;
    }
    catch {
        const result = { saved: false, message: `${summary} Save & close failed. The browser is kept open; retry Save & close.`, outcome };
        session.automation = { state: "failed", message: result.message };
        return result;
    }
}
export function stopContactAutomation(session) {
    session.automationController?.abort();
    if (session.automation?.state === "checking")
        session.automation = { state: "stopped", message: "Contact Us automation stopped. You can continue using the browser manually." };
}
async function openSite(session) {
    stopContactAutomation(session);
    session.navigationError = undefined;
    session.domainBlocked = false;
    const controller = new AbortController();
    session.automationController = controller;
    session.automation = { state: "checking", message: "Checking for a visible Contact Us link (up to 20 seconds)..." };
    try {
        const response = await session.page.goto(session.account.site_url, { waitUntil: "domcontentloaded", timeout: 25000 });
        if (controller.signal.aborted || session.closing)
            return response;
        if (!response || response.status() >= 400) {
            session.automation = { state: "stopped", message: "The website did not load successfully. Contact Us automation stopped." };
            return response;
        }
        if (session.previewOnly) {
            session.automation = { state: "stopped", message: "Site preview ready." };
            return response;
        }
        if (session.gameStart) {
            session.automation = { state: "checking", message: "Waiting for welcome..." };
            return response;
        }
        if (session.manualLogin) {
            session.automation = { state: "stopped", message: "Sign in manually, then Save & close. Automation is paused during login." };
            return response;
        }
        const result = await runContactUsAutomation(session.page, {
            signal: controller.signal,
            onProgress: progress => { if (!controller.signal.aborted && !session.closing)
                session.automation = progress; },
        });
        if (!controller.signal.aborted && !session.closing) {
            session.automation = result;
            if (result.state === "login-required") {
                await pool.query("UPDATE site_accounts SET login_required = TRUE WHERE id = $1", [session.account.id]);
                session.account.login_required = true;
            }
            if ((result.state === "clicked" || result.state === "not-found" || result.state === "login-required") && !session.domainBlocked) {
                session.automationClose = saveAndCloseAfterAutomation(session);
                await session.automationClose;
            }
        }
        return response;
    }
    catch (error) {
        if (session.domainBlocked)
            throw Object.assign(new Error(session.navigationError ?? "Navigation blocked by the saved site's domain lock."), { status: 409 });
        if (!controller.signal.aborted)
            session.automation = { state: "failed", message: "The page did not finish loading. Contact Us automation stopped." };
        throw error;
    }
}
export async function snapshot(session, confirmLogin = false) {
    if (session.saving) {
        if (!confirmLogin)
            return session.saving;
        await session.saving;
    }
    session.saving = (async () => {
        await saveState(session.account.id, await session.context.storageState({ indexedDB: true }));
        await pool.query("UPDATE site_accounts SET last_saved_at = now() WHERE id = $1", [session.account.id]);
        if (confirmLogin && session.manualLogin && !session.page.isClosed() && matchesSiteDomain(session.page.url(), session.account.site_url) && !await hasLoginOption(session.page)) {
            await pool.query("UPDATE site_accounts SET login_required = FALSE WHERE id = $1", [session.account.id]);
            session.account.login_required = false;
        }
        session.saveError = undefined;
    })();
    try {
        await session.saving;
    }
    catch (error) {
        session.saveError = "Session could not be saved. Keep this browser open and retry Save.";
        throw error;
    }
    finally {
        session.saving = undefined;
    }
}
export async function openBrowser(account, options = {}) {
    const existing = sessions.get(account.id);
    if (existing) {
        const session = await existing;
        if (options.automationRun || session.automationRun)
            throw Object.assign(new Error("This account is already in use."), { status: 409 });
        if (session.closing && !session.automationClose)
            throw Object.assign(new Error("Browser is closing. Retry in a moment."), { status: 409 });
        if (session.automationClose)
            return session;
        const modeChanged = session.previewOnly !== (options.previewOnly === true) || session.manualLogin !== (options.manualLogin === true) || session.gameStart !== (options.gameStart === true);
        if (modeChanged) {
            stopContactAutomation(session);
            session.previewOnly = options.previewOnly === true;
            session.manualLogin = options.manualLogin === true;
            session.gameStart = options.gameStart === true;
            session.account = account;
            session.automationTask = openSite(session).catch(() => { session.navigationError ??= "The page did not finish loading."; });
            return session;
        }
        session.touched = Date.now();
        if (account.site_url !== session.account.site_url) {
            session.account = account;
            session.automationTask = openSite(session).catch(() => { session.navigationError ??= "The page did not finish loading. You can retry or enter another address."; });
        }
        return session;
    }
    if (sessions.size >= maxSessions)
        throw Object.assign(new Error("Browser capacity reached. Save and close another browser, then retry."), { status: 429 });
    completedAutomations.delete(account.id);
    const opening = (async () => {
        if (!await allowedBrowserUrl(account.site_url))
            throw Object.assign(new Error("Only public HTTP/HTTPS websites can be opened"), { status: 400 });
        const state = await loadState(account.id);
        const instance = await engine();
        const protocol = await instance.newBrowserCDPSession();
        let userAgent;
        try {
            // Some sites serve unrelated fallback HTML to HeadlessChrome. Keep the
            // installed browser's OS and version while using its regular Chrome UA.
            userAgent = (await protocol.send("Browser.getVersion")).userAgent.replace("HeadlessChrome/", "Chrome/");
        }
        finally {
            await protocol.detach();
        }
        const context = await instance.newContext({ viewport: { width: 1280, height: 800 }, userAgent, storageState: state, acceptDownloads: false, serviceWorkers: "block" });
        try {
            await context.route("**/*", async (route) => {
                if (await allowedBrowserUrl(route.request().url()))
                    await route.continue();
                else
                    await route.abort("blockedbyclient");
            });
            await context.routeWebSocket("**/*", async (socket) => {
                if (await allowedBrowserUrl(socket.url(), true))
                    socket.connectToServer();
                else
                    socket.close();
            });
            const page = await context.newPage();
            const session = { account, context, page, manualLogin: options.manualLogin === true, previewOnly: options.previewOnly === true, gameStart: options.gameStart === true, automationRun: options.automationRun === true, viewers: 0, touched: Date.now() };
            await installDomainLock(context, () => session.account.site_url, message => {
                session.domainBlocked = true;
                session.navigationError = message;
                stopContactAutomation(session);
                session.automation = { state: "stopped", message };
            });
            // Same context is retained for popups (OAuth, consent); viewer switches to the newest tab.
            context.on("page", next => {
                next.on("framenavigated", frame => { if (frame === next.mainFrame() && matchesSiteDomain(next.url(), session.account.site_url))
                    session.page = next; });
                next.on("close", () => { const remaining = context.pages().filter(item => !item.isClosed() && matchesSiteDomain(item.url(), session.account.site_url)); if (remaining.length)
                    session.page = remaining[remaining.length - 1]; });
            });
            context.on("close", () => { if (!session.closing)
                sessions.delete(account.id); });
            const accountExists = await pool.query("UPDATE site_accounts SET last_opened_at = now() WHERE id = $1", [account.id]);
            if (!accountExists.rowCount)
                throw Object.assign(new Error("Site account was removed"), { status: 404 });
            session.automationTask = openSite(session).catch(() => { session.navigationError ??= "The page did not finish loading. You can retry or enter another address."; });
            return session;
        }
        catch (error) {
            await context.close();
            throw error;
        }
    })();
    sessions.set(account.id, opening);
    try {
        return await opening;
    }
    catch (error) {
        sessions.delete(account.id);
        throw error;
    }
}
export async function closeBrowser(id, save = true) {
    const pending = sessions.get(id);
    if (!pending)
        return;
    const session = await pending;
    if (session.closing)
        return;
    session.closing = true;
    stopContactAutomation(session);
    try {
        if (save) {
            // An autosave may have captured storage before the latest login. Wait for
            // it, then take a fresh final snapshot before closing the context.
            if (session.saving)
                await session.saving.catch(() => { });
            await snapshot(session, true);
        }
        else if (session.saving)
            await session.saving.catch(() => { });
        await session.context.close();
        sessions.delete(id);
    }
    catch (error) {
        session.closing = false;
        throw error;
    }
}
export async function removeBrowserAccounts(ids) {
    for (const id of ids) {
        const session = await getRunningSession(id);
        if (session?.automationClose)
            await session.automationClose;
        await closeBrowser(id, false);
        completedAutomations.delete(id);
        await deleteState(id);
    }
}
export async function closeAllBrowsers() {
    await Promise.allSettled([...sessions.keys()].map(async (id) => {
        const session = await getRunningSession(id);
        if (session?.automationClose)
            await session.automationClose;
        await closeBrowser(id);
    }));
    if (browser) {
        await (await browser).close();
        browser = undefined;
    }
}
// Autosave snapshots remain encrypted; idle contexts release VPS memory after five minutes.
const maintenance = setInterval(() => {
    for (const [id, completed] of completedAutomations)
        if (completed.expiresAt <= Date.now())
            completedAutomations.delete(id);
    for (const [id, pending] of sessions)
        void pending.then(async (session) => {
            if (session.closing)
                return;
            const exists = await pool.query("SELECT id FROM site_accounts WHERE id = $1", [id]);
            if (!exists.rowCount) {
                await removeBrowserAccounts([id]);
                return;
            }
            if (session.viewers === 0 && Date.now() - session.touched > 5 * 60000)
                await closeBrowser(id);
            else
                await snapshot(session);
        }).catch(() => { });
}, 5000);
maintenance.unref();
