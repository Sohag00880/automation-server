import { Router } from "express";
import { pool } from "../config/database.js";
import { env } from "../config/env.js";
import { authRouter } from "./auth.js";
import { adminsRouter } from "./admins.js";
import { sitesRouter } from "./sites.js";
import { siteAccountsRouter } from "./site-accounts.js";
import { automationRouter } from "./automation.js";
import { financeRouter } from "./finance.js";
import { depositLimitsRouter } from "./deposit-limits.js";
export const apiRouter = Router();
apiRouter.use("/auth", authRouter);
apiRouter.use("/finance", financeRouter);
apiRouter.use("/deposit-limits", depositLimitsRouter);
apiRouter.use("/admins", adminsRouter);
apiRouter.use("/automation", automationRouter);
apiRouter.use("/sites", sitesRouter);
apiRouter.use("/site-accounts", siteAccountsRouter);
apiRouter.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "browser-automation-api" });
});
apiRouter.get("/health/ready", async (_req, res) => {
    if (!env.databaseUrl) {
        res.status(503).json({ status: "unavailable", database: "not configured" });
        return;
    }
    try {
        await pool.query("SELECT 1");
        res.json({ status: "ok", database: "connected" });
    }
    catch {
        res.status(503).json({ status: "unavailable", database: "disconnected" });
    }
});
