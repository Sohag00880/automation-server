import pg from "pg";
import { env } from "./env.js";
export const pool = new pg.Pool({
    connectionString: env.databaseUrl,
    connectionTimeoutMillis: 20000,
    max: 10,
});
pool.on("error", (error) => {
    console.error("Unexpected PostgreSQL pool error:", error.message);
});
