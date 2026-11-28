import { app } from "./app.js";
import { env } from "./config/env.js";
import { pool } from "./config/database.js";
import { attachBrowserStream } from "./browser/stream.js";
import { closeAllBrowsers } from "./browser/manager.js";
import { periodScheduler } from "./automation/period-scheduler.js";
import { recoverAutomationHistory } from "./automation/history.js";
try {
    await recoverAutomationHistory();
    await periodScheduler.recover();
}
catch (error) {
    const message = error instanceof Error ? error.message : "Unknown database error";
    console.error("Server startup failed while connecting to PostgreSQL:", message);
    console.error("Check database availability, network access and DATABASE_URL, then restart the server.");
    await pool.end();
    process.exit(1);
}
const server = app.listen(env.port, () => {
    console.log(`API running at http://localhost:${env.port}/api`);
});
const browserStreams = attachBrowserStream(server);
periodScheduler.start();
server.on("error", (error) => {
    console.error("Server failed to start:", error.message);
    process.exit(1);
});
function shutdown() {
    const timeout = setTimeout(() => process.exit(1), 30000);
    timeout.unref();
    for (const client of browserStreams.clients)
        client.close(1001, "Server shutting down");
    void periodScheduler.shutdown().then(() => closeAllBrowsers()).finally(() => {
        for (const client of browserStreams.clients)
            client.terminate();
        server.close(() => { void pool.end().then(() => process.exit(0)); });
    });
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
