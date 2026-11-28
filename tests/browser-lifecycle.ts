import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import WebSocket from "ws";

type Request = (path: string, method?: string, body?: unknown, cookie?: string, origin?: string) => Promise<Response>;

export async function browserLifecycle(request: Request, apiBase: string, cookie: string, otherCookie: string, rootCookie: string) {
  const manager = await import("../src/browser/manager.js");
  const storage = await import("../src/browser/storage.js");
  let lastIdentity: string | undefined;
  let lastUserAgent: string | undefined;
  let hideContact = false;
  let bobRequiresLogin = false;
  const contactVisits: string[] = [];
  const homeVisits: string[] = [];
  const fixture = createServer((req, res) => {
    lastUserAgent = req.headers["user-agent"];
    lastIdentity = req.headers.cookie?.match(/identity=([^;]+)/)?.[1];
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const url = new URL(req.url ?? "/", "http://localhost");
    const username = url.searchParams.get("username");
    if (url.pathname === "/contact") contactVisits.push(lastIdentity ?? "anonymous");
    if (url.pathname === "/") homeVisits.push(lastIdentity ?? "anonymous");
    if (url.pathname === "/login" && username) {
      res.setHeader("Set-Cookie", `identity=${encodeURIComponent(username)}; HttpOnly; SameSite=Lax; Path=/`);
      res.end(`<h1 id="identity">Signed in as ${username}</h1>`);
    } else {
      const identity = req.headers.cookie?.match(/identity=([^;]+)/)?.[1];
      res.end(identity ? `<h1 id="identity">Signed in as ${decodeURIComponent(identity)}</h1>${bobRequiresLogin && identity === "bob" ? '<span class="_tabsLabel_quurd_264"><div class="ui-badge__wrapper">&#2482;&#2455;&#2439;&#2472;</div></span>' : ""}<a class="td-button" href="/contact" style="${hideContact ? "display:none" : ""}"><span>Contact Us </span></a>` : '<form action="/login"><label>Username<input id="username" name="username" /></label><button>Sign in</button></form>');
    }
  });
  fixture.listen(0, "127.0.0.1");
  let activeViewer: WebSocket | undefined;
  await new Promise<void>(resolve => fixture.once("listening", resolve));
  const address = fixture.address(); assert.ok(address && typeof address !== "string");
  try {
    console.log("Browser check: account permissions and creation");
    const added = await request("sites", "POST", { name: "Browser persistence fixture", url: `http://127.0.0.1:${address.port}/` }, cookie);
    assert.equal(added.status, 201);
    const site = (await added.json()).site;
    assert.equal((await request(`sites/${site.id}/accounts`, "GET", undefined, rootCookie)).status, 403);
    assert.equal((await request(`sites/${site.id}/accounts`, "GET", undefined, otherCookie)).status, 404);
    assert.equal((await request(`sites/${site.id}/accounts`, "POST", { username: "   " }, cookie)).status, 400);
    const aResponse = await request(`sites/${site.id}/accounts`, "POST", { username: " alice " }, cookie);
    assert.equal(aResponse.status, 201);
    const a = (await aResponse.json()).account; assert.equal(a.username, "alice");
    assert.equal((await request(`sites/${site.id}/accounts`, "POST", { username: "alice" }, cookie)).status, 409);
    const bResponse = await request(`sites/${site.id}/accounts`, "POST", { username: "bob" }, cookie);
    assert.equal(bResponse.status, 201); const b = (await bResponse.json()).account;
    assert.equal((await (await request(`sites/${site.id}/accounts`, "GET", undefined, cookie)).json()).accounts.length, 2);
    for (const action of ["", "/open", "/save", "/close"]) {
      const method = action ? "POST" : "GET";
      assert.equal((await request(`site-accounts/${a.id}${action}`, method, undefined, rootCookie)).status, 403);
      assert.equal((await request(`site-accounts/${a.id}${action}`, method, undefined, otherCookie)).status, 404);
    }
    assert.equal((await request(`site-accounts/${a.id}`, "DELETE", undefined, otherCookie)).status, 404);
    assert.equal((await request(`site-accounts/${a.id}/save`, "POST", undefined, cookie)).status, 409);
    assert.equal((await request(`site-accounts/${a.id}/test-open`, "POST", undefined, cookie)).status, 404);
    assert.equal((await request(`site-accounts/${a.id}/open`, "POST", undefined, cookie)).status, 200);
    assert.equal((await request(`site-accounts/${a.id}/test-open`, "POST", undefined, cookie)).status, 404);
    console.log("Browser check: first isolated browser launched");
    const running = await manager.getRunningSession(a.id); assert.ok(running);
    await running.page.waitForSelector("#username");
    assert.match(lastUserAgent ?? "", /Chrome\//);
    assert.doesNotMatch(lastUserAgent ?? "", /HeadlessChrome/);
    const streamUrl = new URL(apiBase.replace(/^http/, "ws") + "/browser-stream"); streamUrl.searchParams.set("accountId", a.id);
    async function deniedStream(testCookie: string, origin: string) {
      await assert.rejects(new Promise<void>((resolve, reject) => {
        const rejected = new WebSocket(streamUrl, { headers: { Cookie: testCookie, Origin: origin }, handshakeTimeout: 5000 });
        rejected.once("open", () => { rejected.close(); resolve(); }); rejected.once("error", reject);
      }));
    }
    await deniedStream(otherCookie, process.env.CLIENT_ORIGIN ?? "http://localhost:3000");
    await deniedStream(rootCookie, process.env.CLIENT_ORIGIN ?? "http://localhost:3000");
    await deniedStream(cookie, "https://untrusted.example");
    const ws = new WebSocket(streamUrl, { headers: { Cookie: cookie, Origin: process.env.CLIENT_ORIGIN ?? "http://localhost:3000" } });
    activeViewer = ws;
    const firstFrame = new Promise<Buffer>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("No remote browser frame")), 15000);
      ws.on("message", (data, binary) => { if (binary) { clearTimeout(timeout); resolve(Buffer.from(data as Buffer)); } });
    });
    await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    const jpeg = await firstFrame; assert.equal(jpeg[0], 255); assert.equal(jpeg[1], 216);
    console.log("Browser check: authenticated stream and image frame");
    await deniedStream(cookie, process.env.CLIENT_ORIGIN ?? "http://localhost:3000");
    const bounds = await running.page.locator("#username").boundingBox(); assert.ok(bounds);
    ws.send(JSON.stringify({ type: "click", x: bounds.x + 20, y: bounds.y + 10 }));
    ws.send(JSON.stringify({ type: "text", text: "alice" }));
    ws.send(JSON.stringify({ type: "key", key: "Enter" }));
    await running.page.waitForURL(/\/login\?username=alice/);
    console.log("Browser check: remote keyboard login completed");
    assert.match(await running.page.textContent("body") ?? "", /Signed in as alice/);
    await running.page.evaluate(async () => {
      localStorage.setItem("who", "alice");
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open("identity", 1);
        request.onupgradeneeded = () => request.result.createObjectStore("state");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result; const transaction = db.transaction("state", "readwrite");
          transaction.objectStore("state").put("alice", "who");
          transaction.oncomplete = () => { db.close(); resolve(); };
        };
      });
    });
    const viewerClosed = new Promise<void>(resolve => ws.once("close", () => resolve()));
    assert.equal((await request(`site-accounts/${a.id}/close`, "POST", undefined, cookie)).status, 200);
    await viewerClosed;
    console.log("Browser check: first session saved and closed");
    const encrypted = await readFile(join(storage.browserDataDir, `${a.id}.enc`));
    assert.equal(encrypted.includes(Buffer.from('"cookies"')), false);
    assert.equal(encrypted.includes(Buffer.from('"alice"')), false);
    const key = process.env.BROWSER_STATE_KEY;
    process.env.BROWSER_STATE_KEY = "0".repeat(64);
    await assert.rejects(storage.loadState(a.id), /decrypt/);
    process.env.BROWSER_STATE_KEY = key;
    assert.equal((await request(`site-accounts/${b.id}/open`, "POST", undefined, cookie)).status, 200);
    const second = await manager.getRunningSession(b.id); assert.ok(second);
    await second.page.waitForSelector("#username");
    assert.equal((await second.context.cookies()).some(item => item.name === "identity"), false);
    manager.stopContactAutomation(second); // Simulate manual input through the viewer.
    await second.page.fill("#username", "bob"); await second.page.press("#username", "Enter");
    await second.page.waitForURL(/\/login\?username=bob/);
    await second.page.evaluate(() => localStorage.setItem("who", "bob"));
    await manager.closeAllBrowsers();
    assert.equal((await storage.loadState(b.id))?.cookies.find(item => item.name === "identity")?.value, "bob");
    console.log("Browser check: two sessions saved; browser process stopped");
    // Successful manual-viewer automation saves and closes without user input.
    const savedBeforeClose = await storage.loadState(a.id); assert.ok(savedBeforeClose);
    async function waitForAutomaticClose(id: string, timeoutMs = 15000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const completed = manager.getAutomationCompletion(id);
        if (completed) { assert.equal(completed.saved, true); assert.equal(manager.isBrowserOpen(id), false); return; }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.fail("Automation did not save and close the browser");
    }
    hideContact = true;
    assert.equal((await request(`site-accounts/${a.id}/open`, "POST", undefined, cookie)).status, 200);
    const restoredA = await manager.getRunningSession(a.id); assert.ok(restoredA);
    await restoredA.page.waitForSelector("#identity");
    const liveViewer = new WebSocket(streamUrl, { headers: { Cookie: cookie, Origin: process.env.CLIENT_ORIGIN ?? "http://localhost:3000" } });
    activeViewer = liveViewer;
    const liveCompletion = new Promise<{ type: string; saved: boolean }>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Connected viewer received no saved completion")), 15000);
      liveViewer.on("message", (data, binary) => {
        if (binary) return;
        const message = JSON.parse(data.toString());
        if (message.type === "completed") { clearTimeout(timeout); resolve(message); }
      });
      liveViewer.once("error", error => { clearTimeout(timeout); reject(error); });
    });
    await new Promise<void>((resolve, reject) => { liveViewer.once("open", resolve); liveViewer.once("error", reject); });
    hideContact = false;
    await restoredA.page.locator("a.td-button").evaluate(element => { (element as HTMLElement).style.display = ""; });
    assert.equal((await liveCompletion).saved, true);
    await waitForAutomaticClose(a.id);
    const automaticallySaved = await storage.loadState(a.id); assert.ok(automaticallySaved);
    assert.equal(automaticallySaved.cookies.find(item => item.name === "identity")?.value, "alice");
    assert.deepEqual(automaticallySaved.origins, savedBeforeClose.origins, "localStorage and IndexedDB must survive automatic Save & close");
    assert.equal(contactVisits.at(-1), "alice");

    // The viewer may connect only after a fast run has already closed.
    const completedSocket = new WebSocket(streamUrl, { headers: { Cookie: cookie, Origin: process.env.CLIENT_ORIGIN ?? "http://localhost:3000" } });
    const completedFrame = await new Promise<{ type: string; saved: boolean }>((resolve, reject) => {
      const timeout = setTimeout(() => { completedSocket.terminate(); reject(new Error("No saved completion event")); }, 10000);
      completedSocket.once("error", error => { clearTimeout(timeout); reject(error); });
      completedSocket.once("message", data => { clearTimeout(timeout); resolve(JSON.parse(data.toString())); });
    });
    assert.equal(completedFrame.type, "completed"); assert.equal(completedFrame.saved, true);
    completedSocket.close();

    assert.equal((await request(`site-accounts/${b.id}/open`, "POST", undefined, cookie)).status, 200);
    await waitForAutomaticClose(b.id);
    const savedB = await storage.loadState(b.id); assert.ok(savedB);
    assert.equal(savedB.cookies.find(item => item.name === "identity")?.value, "bob");
    assert.ok(savedB.origins.some(origin => origin.localStorage.some(item => item.name === "who" && item.value === "bob")));
    assert.equal(contactVisits.at(-1), "bob");
    console.log("Browser check: both identities restored, automatically saved/closed, and completion stream delivered");

    // Failed storage capture must not close the browser or replace the saved login.
    hideContact = true;
    assert.equal((await request(`site-accounts/${b.id}/open`, "POST", undefined, cookie)).status, 200);
    const retryBrowser = await manager.getRunningSession(b.id); assert.ok(retryBrowser);
    await retryBrowser.page.waitForSelector("#identity");
    const originalStorageState = retryBrowser.context.storageState.bind(retryBrowser.context);
    retryBrowser.context.storageState = async () => { throw new Error("Fixture storage failure"); };
    try {
      if (retryBrowser.saving) await retryBrowser.saving.catch(() => {});
      const beforeSaveFailure = await readFile(join(storage.browserDataDir, `${b.id}.enc`));
      hideContact = false;
      await retryBrowser.page.locator("a.td-button").evaluate(element => { (element as HTMLElement).style.display = ""; });
      for (let attempt = 0; attempt < 100 && !retryBrowser.automationClose; attempt++) await new Promise(resolve => setTimeout(resolve, 50));
      assert.ok(retryBrowser.automationClose);
      assert.equal((await retryBrowser.automationClose).saved, false);
      assert.equal(manager.isBrowserOpen(b.id), true);
      assert.equal(retryBrowser.page.isClosed(), false);
      assert.deepEqual(await readFile(join(storage.browserDataDir, `${b.id}.enc`)), beforeSaveFailure);
    } finally { retryBrowser.context.storageState = originalStorageState; }
    assert.equal((await request(`site-accounts/${b.id}/close`, "POST", undefined, cookie)).status, 200);
    console.log("Browser check: failed automatic save kept browser and previous login intact; manual retry succeeded");

    // With no matching link: use the real default 20s + one refresh + 20s,
    // then save and close while retaining the restored login.
    hideContact = true;
    const homesBeforeRetry = homeVisits.filter(identity => identity === "alice").length;
    const contactsBeforeRetry = contactVisits.length;
    assert.equal((await request(`site-accounts/${a.id}/open`, "POST", undefined, cookie)).status, 200);
    const retryViewer = new WebSocket(streamUrl, { headers: { Cookie: cookie, Origin: process.env.CLIENT_ORIGIN ?? "http://localhost:3000" } });
    activeViewer = retryViewer;
    let sawRefresh = false, retrySaved = false;
    const retryCompletion = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Retry viewer did not receive saved completion")), 60000);
      retryViewer.on("message", (data, binary) => {
        if (binary) return;
        const message = JSON.parse(data.toString());
        if (message.type === "automation" && /Refreshing once/.test(message.message)) sawRefresh = true;
        if (message.type === "completed" && message.saved) { retrySaved = true; clearTimeout(timeout); resolve(); }
      });
      retryViewer.once("close", (code, reason) => { if (!retrySaved) { clearTimeout(timeout); reject(new Error(`Retry viewer disconnected before completion: ${code} ${reason.toString()}`)); } });
      retryViewer.once("error", error => { clearTimeout(timeout); reject(error); });
    });
    await retryCompletion;
    assert.equal(sawRefresh, true, "The connected viewer must stay alive through the refresh and receive progress");
    await waitForAutomaticClose(a.id, 55000);
    const missingCompletion = manager.getAutomationCompletion(a.id);
    assert.equal(missingCompletion?.outcome, "not-found");
    assert.match(missingCompletion?.message ?? "", /not found after one refresh/);
    const recoveredStatus = await (await request(`site-accounts/${a.id}`, "GET", undefined, cookie)).json();
    assert.equal(recoveredStatus.account.is_open, false);
    assert.equal(recoveredStatus.completion.saved, true);
    assert.equal(homeVisits.filter(identity => identity === "alice").length, homesBeforeRetry + 2);
    assert.equal(contactVisits.length, contactsBeforeRetry);
    assert.equal((await storage.loadState(a.id))?.cookies.find(item => item.name === "identity")?.value, "alice");
    hideContact = false;
    console.log("Browser check: two real 20-second waits, one refresh, and automatic Save & close preserved login");
    // A visible login option stops automation, persists the warning, and allows
    // the next manual login without immediately closing the browser again.
    hideContact = true;
    assert.equal((await request(`site-accounts/${a.id}/open`, "POST", undefined, cookie)).status, 200);
    const loginSession = await manager.getRunningSession(a.id); assert.ok(loginSession);
    await loginSession.page.waitForSelector("#identity");
    await loginSession.page.evaluate(() => {
      const host = document.createElement("span"); host.className = "_tabsLabel_quurd_264";
      host.innerHTML = '<div class="ui-badge__wrapper">&#2482;&#2455;&#2439;&#2472;</div>';
      document.body.appendChild(host);
    });
    await waitForAutomaticClose(a.id, 10000);
    const loginStatus = await (await request(`site-accounts/${a.id}`, "GET", undefined, cookie)).json();
    assert.equal(loginStatus.account.login_required, true);
    assert.equal(loginStatus.completion.outcome, "login-required");
    // A persisted warning must not silently bypass automation on Open site.
    assert.equal((await request(`site-accounts/${a.id}/open`, "POST", undefined, cookie)).status, 200);
    const flaggedRun = await manager.getRunningSession(a.id); assert.ok(flaggedRun);
    assert.equal(flaggedRun.manualLogin, false);
    await flaggedRun.page.waitForSelector("#identity");
    await flaggedRun.page.evaluate(() => {
      const host = document.createElement("span"); host.className = "_tabsLabel_quurd_264";
      host.innerHTML = '<div class="ui-badge__wrapper">&#2482;&#2455;&#2439;&#2472;</div>';
      document.body.appendChild(host);
    });
    await waitForAutomaticClose(a.id, 10000);
    assert.equal(manager.getAutomationCompletion(a.id)?.outcome, "login-required");

    assert.equal((await request(`site-accounts/${a.id}/open`, "POST", { manualLogin: true }, cookie)).status, 200);
    const manualLogin = await manager.getRunningSession(a.id); assert.ok(manualLogin);
    await manualLogin.page.waitForSelector("#identity");
    assert.equal(manualLogin.manualLogin, true);
    assert.equal((await request(`site-accounts/${a.id}/close`, "POST", undefined, cookie)).status, 200);
    const loggedInStatus = await (await request(`site-accounts/${a.id}`, "GET", undefined, cookie)).json();
    assert.equal(loggedInStatus.account.login_required, false);
    hideContact = false;
    // A server-side batch uses saved logins without any connected viewer.
    bobRequiresLogin = true;
    assert.equal((await request("automation", "PATCH", { enabled: true }, cookie)).status, 200);
    assert.equal((await request("automation/start", "POST", undefined, cookie)).status, 202);
    assert.equal((await request("automation/start", "POST", undefined, cookie)).status, 409);
    let batch;
    for (let i = 0; i < 120; i++) {
      batch = (await (await request("automation", "GET", undefined, cookie)).json()).automation;
      if (!batch.running) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.equal(batch.running, false);
    assert.equal(batch.enabled, false);
    assert.equal(batch.processed, 2);
    assert.deepEqual(batch.results.map((item: { id: string }) => item.id), [a.id, b.id]);
    assert.deepEqual(batch.results.map((item: { state: string }) => item.state), ["completed", "login-required"]);
    assert.equal(manager.isBrowserOpen(a.id), false);
    assert.equal(manager.isBrowserOpen(b.id), false);
    const otherBatch = (await (await request("automation", "GET", undefined, otherCookie)).json()).automation;
    assert.equal(otherBatch.total, 0);
    assert.equal(otherBatch.running, false);
    // Persisted run summaries/results can be read and deleted only by their owner.
    const { pool } = await import("../src/config/database.js");
    const { history, recoverAutomationHistory } = await import("../src/automation/history.js");
    const ownerId = loginSession.account.owner_id;
    const otherUser = (await (await request("auth/me", "GET", undefined, otherCookie)).json()).user;
    assert.equal((await request("automation/history", "GET", undefined, rootCookie)).status, 403);
    assert.equal((await request("automation/history")).status, 401);
    assert.equal((await request("automation/history?page=0", "GET", undefined, cookie)).status, 400);
    const runs = (await (await request("automation/history", "GET", undefined, cookie)).json()).runs;
    const savedRun = runs[0];
    assert.equal(savedRun.state, "completed"); assert.equal(savedRun.processed, 2);
    const savedDetails = (await (await request(`automation/history/${savedRun.id}`, "GET", undefined, cookie)).json());
    assert.deepEqual(savedDetails.accounts.map((item: { username: string }) => item.username), ["alice", "bob"]);
    assert.deepEqual(savedDetails.accounts.map((item: { state: string }) => item.state), ["completed", "login-required"]);
    assert.equal((await request(`automation/history/${savedRun.id}`, "GET", undefined, otherCookie)).status, 404);
    assert.equal((await request(`automation/history/${savedRun.id}`, "DELETE", undefined, otherCookie)).status, 404);
    assert.equal((await request(`automation/history/${savedRun.id}`, "DELETE", undefined, cookie)).status, 200);
    assert.equal((await pool.query("SELECT id FROM automation_run_accounts WHERE run_id=$1", [savedRun.id])).rowCount, 0);
    assert.equal((await request(`automation/history/${savedRun.id}`, "GET", undefined, cookie)).status, 404);
    const otherRun = await history.begin(otherUser.id); await history.finish(otherRun, "completed", "Other admin history");
    const staleRun = await history.begin(ownerId);
    await history.queue(staleRun, 51);
    await pool.query("INSERT INTO automation_run_accounts (id, run_id, account_id, site_id, site_name, username, state, message, position) SELECT gen_random_uuid(), $1, $2, $3, 'Deleted site snapshot', 'saved-name', 'completed', 'Done', n FROM generate_series(0,50) n", [staleRun, a.id, a.site_id]);
    await pool.query("UPDATE automation_runs SET processed=51 WHERE id=$1", [staleRun]);
    assert.equal((await request("automation/history", "DELETE", undefined, cookie)).status, 409);
    assert.equal((await request(`automation/history/${staleRun}`, "DELETE", undefined, cookie)).status, 409);
    await recoverAutomationHistory();
    const recovered = (await (await request(`automation/history/${staleRun}`, "GET", undefined, cookie)).json());
    assert.equal(recovered.run.state, "interrupted"); assert.equal(recovered.accounts.length, 50);
    const nextEntries = (await (await request(`automation/history/${staleRun}?page=2`, "GET", undefined, cookie)).json());
    assert.equal(nextEntries.accounts.length, 1);
    const extraRuns = Array.from({ length: 21 }, () => randomUUID());
    await pool.query("INSERT INTO automation_runs(id,owner_id,state) SELECT unnest($1::uuid[]), $2, 'completed'", [extraRuns, ownerId]);
    const pageTwo = (await (await request("automation/history?page=2", "GET", undefined, cookie)).json());
    assert.ok(pageTwo.runs.length > 0);
    assert.equal((await request("automation/history", "DELETE", undefined, cookie)).status, 200);
    assert.equal((await pool.query("SELECT id FROM automation_runs WHERE owner_id=$1", [ownerId])).rowCount, 0);
    assert.equal((await pool.query("SELECT id FROM automation_run_accounts WHERE run_id=$1", [staleRun])).rowCount, 0);
    assert.equal((await pool.query("SELECT id FROM automation_runs WHERE id=$1", [otherRun])).rowCount, 1);
    console.log("History check: durable summaries/results, ownership, pagination, interrupted recovery, delete cascade and Delete all passed");
    bobRequiresLogin = false;
    console.log("Browser check: sequential server batch completed, marked login required, closed both browsers and switched off");
    assert.equal((await request(`site-accounts/${a.id}`, "DELETE", undefined, cookie)).status, 200);
    assert.equal(manager.isBrowserOpen(a.id), false);
    await assert.rejects(readFile(join(storage.browserDataDir, `${a.id}.enc`)), { code: "ENOENT" });
    const detail = await (await request(`site-accounts/${b.id}`, "GET", undefined, cookie)).json();
    assert.ok(detail.account.last_saved_at); assert.equal(detail.account.owner_id, undefined);
    return { retainedAccountId: b.id };
  } finally {
    activeViewer?.terminate();
    await manager.closeAllBrowsers();
    fixture.closeAllConnections();
    await new Promise<void>(resolve => fixture.close(() => resolve()));
  }
}
