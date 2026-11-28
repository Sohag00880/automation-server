import { pool } from "../config/database.js";
import { openBrowser, closeBrowser, getRunningSession, stopContactAutomation } from "../browser/manager.js";
import { AutomationRunner } from "./runner.js";
import { history } from "./history.js";
export const automationRunner = new AutomationRunner({
    history,
    async list(ownerId, siteIds) {
        const result = await pool.query("SELECT a.id, a.site_id, a.username, s.name AS site_name FROM site_accounts a JOIN sites s ON s.id = a.site_id JOIN users u ON u.id = s.owner_id WHERE s.owner_id = $1 AND u.role = 'admin' AND ($2::uuid[] IS NULL OR (s.id = ANY($2) AND s.period_hours IS NOT NULL)) ORDER BY s.created_at DESC, s.id, a.created_at, a.id", [ownerId, siteIds ?? null]);
        return result.rows;
    },
    async execute(ownerId, account, signal) {
        if (signal.aborted)
            return { state: "skipped", message: "Stopped." };
        const result = await pool.query("SELECT a.*, s.owner_id, s.name AS site_name, s.url AS site_url FROM site_accounts a JOIN sites s ON s.id = a.site_id JOIN users u ON u.id = s.owner_id WHERE a.id = $1 AND s.owner_id = $2 AND u.role = 'admin'", [account.id, ownerId]);
        if (!result.rows[0])
            return { state: "skipped", message: "Account or site was removed." };
        if (signal.aborted)
            return { state: "skipped", message: "Stopped." };
        let session;
        try {
            session = await openBrowser(result.rows[0], { automationRun: true });
        }
        catch {
            return { state: "skipped", message: "Browser is busy or could not start. Close any manually opened browser before retrying." };
        }
        // A timeout or switch-off interrupts waiting immediately. The current
        // account is saved and closed before another account can start.
        let timeout;
        let abort;
        try {
            const interrupted = new Promise(resolve => {
                abort = () => resolve("interrupted");
                signal.addEventListener("abort", abort, { once: true });
                timeout = setTimeout(() => resolve("interrupted"), 120000);
                if (signal.aborted)
                    abort();
            });
            const finished = await Promise.race([session.automationTask?.then(() => "finished"), interrupted]);
            if (finished === "interrupted")
                stopContactAutomation(session);
            if (session.automationClose) {
                const completion = await session.automationClose;
                if (!completion.saved)
                    throw new Error("Save failed");
            }
            else {
                stopContactAutomation(session);
                await closeBrowser(account.id);
            }
            if (finished === "interrupted")
                return { state: "failed", message: signal.aborted ? "Stopped by you." : "Account timed out; session saved and closed." };
            const state = session.automation?.state;
            return { state: state === "login-required" ? "login-required" : state === "clicked" ? "completed" : "failed", message: session.automation?.message ?? "Automation ended." };
        }
        finally {
            clearTimeout(timeout);
            if (abort)
                signal.removeEventListener("abort", abort);
            // Never continue a background check after the queue has advanced.
            stopContactAutomation(session);
            const current = await getRunningSession(account.id);
            if (current === session && !session.closing)
                await closeBrowser(account.id);
        }
    },
});
