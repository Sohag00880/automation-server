import express, { type ErrorRequestHandler } from "express";
import cors from "cors";
import helmet from "helmet";
import { env } from "./config/env.js";
import { apiRouter } from "./routes/index.js";

export const app = express();
app.disable("x-powered-by");
if (env.nodeEnv === "production") app.set("trust proxy", 1);
app.use(helmet());
app.use(cors({ origin: env.clientOrigin, credentials: true }));
app.use((req, res, next) => {
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && req.headers.origin && req.headers.origin !== env.clientOrigin) {
    res.status(403).json({ message: "Origin not allowed" });
    return;
  }
  next();
});
app.use("/api", (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
app.use(express.json({ limit: "1mb" }));
app.use("/api", apiRouter);
app.use((_req, res) => {
  res.status(404).json({ message: "Route not found" });
});
const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  const status = Number(error.status ?? 500);
  const safeStatus = status >= 400 && status < 600 ? status : 500;
  if (safeStatus >= 500) console.error(error);
  res.status(safeStatus).json({ message: safeStatus >= 500 ? "Internal server error" : "Invalid request" });
};
app.use(errorHandler);
