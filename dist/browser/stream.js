import { WebSocketServer, WebSocket } from "ws";
import { consumeStreamTicket } from "./stream-ticket.js";
import { authenticateSession, authenticateStoredSession } from "../middleware/auth.js";
import { env } from "../config/env.js";
import { pool } from "../config/database.js";
import { getRunningSession, getAutomationCompletion, snapshot, stopContactAutomation } from "./manager.js";
import { allowedBrowserUrl } from "./network.js";
import { matchesSiteDomain } from "./domain-lock.js";
export function attachBrowserStream(server) {
    const wss = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: false });
    server.on("upgrade", async (req, socket, head) => {
        try {
            const url = new URL(req.url ?? "/", "http://localhost");
            if (url.pathname !== "/api/browser-stream") {
                socket.destroy();
                return;
            }
            if (req.headers.origin !== env.clientOrigin) {
                socket.destroy();
                return;
            }
            const id = url.searchParams.get("accountId");
            const ticketToken = url.searchParams.get("ticket");
            const ticket = ticketToken && id ? consumeStreamTicket(ticketToken, id) : null;
            const auth = ticketToken
                ? ticket ? await authenticateStoredSession(ticket.userId, ticket.sessionId) : null
                : await authenticateSession(req);
            if (!auth || auth.user.role !== "admin" || !id || !/^[0-9a-f-]{36}$/i.test(id)) {
                socket.destroy();
                return;
            }
            const owned = await pool.query("SELECT a.id FROM site_accounts a JOIN sites s ON s.id = a.site_id WHERE a.id = $1 AND s.owner_id = $2", [id, auth.user.id]);
            const session = await getRunningSession(id);
            if (!owned.rowCount) {
                socket.destroy();
                return;
            }
            const completed = session?.automationClose ? await session.automationClose : !session ? getAutomationCompletion(id) : undefined;
            if (completed?.saved) {
                wss.handleUpgrade(req, socket, head, ws => {
                    ws.on("error", () => { });
                    ws.send(JSON.stringify({ type: "completed", ...completed }));
                    ws.close(1000, "Automation completed and saved");
                });
                return;
            }
            if (!session || session.automationRun || session.closing || session.viewers > 0) {
                socket.destroy();
                return;
            }
            wss.handleUpgrade(req, socket, head, ws => {
                session.viewers++;
                session.touched = Date.now();
                let sending = false, closed = false, checking = false, actions = Promise.resolve(), queued = 0;
                let reportedAutomation;
                let authorizedUntil = Date.now() + 15000;
                let alive = true;
                ws.on("pong", () => { alive = true; });
                const heartbeat = setInterval(() => {
                    if (!alive) {
                        ws.terminate();
                        return;
                    }
                    alive = false;
                    ws.ping();
                }, 10000);
                const reply = (value) => { if (ws.readyState === WebSocket.OPEN)
                    ws.send(JSON.stringify(value)); };
                let completionSent = false;
                const browserClosed = async () => {
                    const result = session.automationClose ? await session.automationClose : undefined;
                    if (result?.saved && !completionSent) {
                        completionSent = true;
                        reply({ type: "completed", ...result });
                    }
                    ws.close(1000, result?.saved ? "Automation completed and saved" : "Browser closed");
                };
                const onBrowserClosed = () => { void browserClosed(); };
                session.context.once("close", onBrowserClosed);
                reply({ type: "ready", width: 1280, height: 800 });
                const frames = setInterval(async () => {
                    if (Date.now() > authorizedUntil) {
                        ws.close(1008, "Unable to verify session");
                        return;
                    }
                    if (sending || closed || ws.bufferedAmount > 500000 || session.closing)
                        return;
                    sending = true;
                    try {
                        const page = session.page;
                        const frame = await page.screenshot({ type: "jpeg", quality: 65, timeout: 5000 });
                        if (ws.readyState === WebSocket.OPEN) {
                            ws.send(frame);
                            reply({ type: "status", url: page.url(), title: await page.title().catch(() => ""), error: session.saveError ?? session.navigationError ?? null });
                            if (session.gameStatus && reportedAutomation !== session.gameStatus) {
                                reportedAutomation = session.gameStatus;
                                reply({ type: "game", message: session.gameStatus });
                            }
                            if (!session.gameStatus && session.automation && reportedAutomation !== session.automation.message) {
                                reportedAutomation = session.automation.message;
                                reply({ type: "automation", ...session.automation });
                            }
                        }
                    }
                    catch {
                        if (session.closing || session.context.pages().length === 0)
                            await browserClosed();
                    }
                    finally {
                        sending = false;
                    }
                }, 300);
                const authorization = setInterval(async () => {
                    if (checking)
                        return;
                    checking = true;
                    try {
                        const current = await authenticateStoredSession(auth.user.id, auth.sessionId);
                        const exists = await pool.query("SELECT a.id FROM site_accounts a JOIN sites s ON s.id = a.site_id WHERE a.id = $1 AND s.owner_id = $2", [id, auth.user.id]);
                        if (!current || current.user.role !== "admin" || !exists.rowCount || (session.closing && !session.automationClose))
                            ws.close(1008, "Session ended");
                        else
                            authorizedUntil = Date.now() + 15000;
                    }
                    catch {
                        ws.close(1011, "Session check failed");
                    }
                    finally {
                        checking = false;
                    }
                }, 5000);
                ws.on("message", raw => {
                    if (queued >= 30) {
                        reply({ type: "error", message: "Too many inputs. Please wait." });
                        return;
                    }
                    let input;
                    try {
                        input = JSON.parse(raw.toString());
                        if (!input || typeof input !== "object")
                            return;
                    }
                    catch {
                        return;
                    }
                    queued++;
                    actions = actions.then(async () => {
                        if (closed || session.closing || session.automationRun || Date.now() > authorizedUntil)
                            return;
                        session.touched = Date.now();
                        if (["click", "text", "key", "scroll", "navigate", "back", "reload"].includes(String(input.type)))
                            stopContactAutomation(session);
                        const page = session.page;
                        switch (input.type) {
                            case "click": {
                                const x = Number(input.x), y = Number(input.y);
                                if (Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1280 && y >= 0 && y <= 800)
                                    await page.mouse.click(x, y, { clickCount: input.double ? 2 : 1 });
                                break;
                            }
                            case "text":
                                if (typeof input.text === "string" && input.text.length <= 10000)
                                    await page.keyboard.insertText(input.text);
                                break;
                            case "key":
                                if (typeof input.key === "string" && /^(?:(?:Control|Meta|Shift|Alt)\+)*(?:[A-Za-z0-9]|Enter|Tab|Backspace|Delete|Escape|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|Space)$/.test(input.key))
                                    await page.keyboard.press(input.key);
                                break;
                            case "scroll": {
                                const delta = Number(input.delta ?? 0);
                                const deltaX = Number(input.deltaX ?? 0);
                                if (Number.isFinite(delta) && Number.isFinite(deltaX)) {
                                    const x = Number(input.x), y = Number(input.y);
                                    if (Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1280 && y >= 0 && y <= 800)
                                        await page.mouse.move(x, y);
                                    await page.mouse.wheel(Math.max(-1500, Math.min(1500, deltaX)), Math.max(-1500, Math.min(1500, delta)));
                                }
                                break;
                            }
                            case "navigate": {
                                if (typeof input.url !== "string" || input.url.length > 2048 || !await allowedBrowserUrl(input.url)) {
                                    reply({ type: "error", message: "Enter a public HTTP/HTTPS URL" });
                                    break;
                                }
                                if (!matchesSiteDomain(input.url, session.account.site_url)) {
                                    reply({ type: "error", message: "This browser can only navigate within the saved site's domain." });
                                    break;
                                }
                                session.navigationError = undefined;
                                session.domainBlocked = false;
                                await page.goto(input.url, { waitUntil: "domcontentloaded", timeout: 20000 });
                                break;
                            }
                            case "back":
                                await page.goBack({ waitUntil: "domcontentloaded", timeout: 20000 });
                                break;
                            case "reload":
                                await page.reload({ waitUntil: "domcontentloaded", timeout: 20000 });
                                break;
                            case "save":
                                await snapshot(session, true);
                                reply({ type: "saved", at: new Date().toISOString() });
                                break;
                        }
                    }).catch(() => { reply({ type: "error", message: "The browser could not finish that action. Check the page and retry." }); }).finally(() => { queued--; });
                });
                ws.on("error", () => { });
                ws.on("close", () => {
                    session.context.off("close", onBrowserClosed);
                    closed = true;
                    clearInterval(frames);
                    clearInterval(authorization);
                    clearInterval(heartbeat);
                    session.viewers = Math.max(0, session.viewers - 1);
                    session.touched = Date.now();
                    if (!session.closing)
                        void snapshot(session).catch(() => { });
                });
            });
        }
        catch {
            socket.destroy();
        }
    });
    return wss;
}
