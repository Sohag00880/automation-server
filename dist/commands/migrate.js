import { migrate } from "../db/migrate.js";
import { pool } from "../config/database.js";
try {
    await migrate();
    console.log("Database migrations applied.");
}
catch (error) {
    console.error("Migration failed:", error instanceof Error ? error.message : "Unknown error");
    process.exitCode = 1;
}
finally {
    await pool.end();
}
