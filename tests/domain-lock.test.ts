import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { chromium } from "playwright-core";
import { installDomainLock, matchesSiteDomain } from "../src/browser/domain-lock.js";

test("domain matching keeps the exact saved hostname", () => {
  assert.equal(matchesSiteDomain("https://example.com/contact", "http://example.com/"), true);
  for (const target of ["https://example.vip/", "https://www.example.com/", "https://example.com.other.test/", "https://sub.example.com/", "data:text/html,test", "not-a-url"]) {
    assert.equal(matchesSiteDomain(target, "https://example.com/"), false, target);
  }
});

test("domain lock blocks HTTP/JS/link/popup navigation while preserving same-host cookies and external resources", async () => {
  let foreignDocuments = 0, externalResources = 0;
  const fixture = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture.test");
    const port = (fixture.address() as { port: number }).port;
    const foreign = `http://localhost:${port}`;
    if (url.pathname === "/outside") foreignDocuments++;
    if (url.pathname === "/asset.js") { externalResources++; res.setHeader("Content-Type", "text/javascript"); res.end("window.externalAssetLoaded = true;"); return; }
    if (url.pathname === "/redirect") { res.writeHead(302, { Location: foreign + "/outside" }); res.end(); return; }
    if (url.pathname === "/chain") { res.writeHead(302, { Location: "/redirect" }); res.end(); return; }
    if (url.pathname === "/same") { res.writeHead(302, { Location: "/profile", "Set-Cookie": "identity=fixture; Path=/; HttpOnly; SameSite=Lax" }); res.end(); return; }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (url.pathname === "/frame") { res.end("<h1>Embedded content</h1>"); return; }
    if (url.pathname === "/profile") { res.end(`<h1>Profile</h1><p>${req.headers.cookie ?? ""}</p>`); return; }
    res.end(`<h1>Original page</h1><script src="${foreign}/asset.js"></script><iframe src="${foreign}/frame"></iframe><a id="outside" href="${foreign}/outside">External</a><a id="popup" target="_blank" href="${foreign}/outside">Popup</a>`);
  });
  await new Promise<void>(resolve => fixture.listen(0, "0.0.0.0", resolve));
  const origin = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
  let browser;
  try {
    browser = await chromium.launch({ headless: true, chromiumSandbox: process.platform === "linux", channel: process.env.BROWSER_CHANNEL || (process.platform === "win32" ? "chrome" : undefined), executablePath: process.env.BROWSER_EXECUTABLE_PATH || undefined });
    const context = await browser.newContext({ serviceWorkers: "block" });
    // Match the application: public-network routing remains in the fallback chain.
    await context.route("**/*", route => route.continue());
    const messages: string[] = [];
    let siteUrl = origin;
    const page = await context.newPage();
    await installDomainLock(context, () => siteUrl, message => messages.push(message));

    await page.goto(origin + "/same");
    assert.equal(page.url(), origin + "/profile");
    assert.match(await page.locator("body").innerText(), /identity=fixture/);
    assert.equal(messages.length, 0);
    await page.evaluate(() => localStorage.setItem("identity", "fixture"));
    const savedState = await context.storageState({ indexedDB: true });

    for (const path of ["/redirect", "/chain"]) {
      await page.goto(origin + path);
      assert.equal(new URL(page.url()).hostname, "127.0.0.1");
      assert.match(await page.locator("body").innerText(), /Navigation blocked/);
      assert.equal(foreignDocuments, 0);
      assert.ok(messages.at(-1)?.includes("locked to 127.0.0.1"));
    }
    await page.goto(origin);
    assert.ok(externalResources > 0, "External JS assets must keep working");
    await page.locator("iframe").contentFrame().locator("h1").waitFor();
    await page.locator("#outside").click().catch(() => {});
    assert.equal(foreignDocuments, 0);
    assert.equal(new URL(page.url()).hostname, "127.0.0.1");

    const restored = await browser.newContext({ storageState: savedState, serviceWorkers: "block" });
    const restoredPage = await restored.newPage();
    await installDomainLock(restored, () => origin, message => messages.push(message));
    await restoredPage.goto(origin + "/profile");
    assert.match(await restoredPage.locator("body").innerText(), /identity=fixture/);
    assert.equal(await restoredPage.evaluate(() => localStorage.getItem("identity")), "fixture");
    await restored.close();

    await page.goto(origin);
    const beforePopup = messages.length;
    await page.locator("#popup").click();
    await assertEventually(() => messages.length > beforePopup);
    assert.equal(foreignDocuments, 0);

    // Site edits update the lock without trusting the page's current hostname.
    siteUrl = origin.replace("127.0.0.1", "localhost");
    await page.goto(siteUrl + "/profile");
    assert.equal(new URL(page.url()).hostname, "localhost");

    siteUrl = origin;
    await page.goto(origin);
    const previousMessages = messages.length;
    await page.evaluate(url => { location.href = url; }, origin.replace("127.0.0.1", "localhost") + "/outside");
    await assertEventually(() => messages.length > previousMessages);
    assert.equal(foreignDocuments, 0);
    assert.equal(new URL(page.url()).hostname, "127.0.0.1");
  } finally {
    await browser?.close();
    fixture.closeAllConnections();
    await new Promise<void>(resolve => fixture.close(() => resolve()));
  }
});

async function assertEventually(check: () => boolean) {
  for (let i = 0; i < 40; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(check(), "Expected the navigation guard to report a blocked request");
}
