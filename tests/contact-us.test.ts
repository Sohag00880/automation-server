import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { clickContactUs, runContactUsAutomation } from "../src/browser/contact-us.js";

test("Contact Us automation clicks once and stops on missing, ambiguous, blocked or cancelled targets", async () => {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: process.platform === "linux", channel: process.env.BROWSER_CHANNEL || (process.platform === "win32" ? "chrome" : undefined), executablePath: process.env.BROWSER_EXECUTABLE_PATH || undefined });
  try {
    const context = await browser.newContext({ serviceWorkers: "block" });
    let visits = 0;
    await context.route("**/*", async route => {
      visits++;
      await route.fulfill({ contentType: "text/html", body: '<h1>Contact destination</h1><a class="td-button" href="https://fixture.example/again">Contact Us</a>' });
    });
    const page = await context.newPage();
    await page.setContent('<a class="td-button" href="https://fixture.example/contact"><span> Contact Us </span></a>');
    assert.equal((await clickContactUs(page)).state, "clicked");
    assert.equal(page.url(), "https://fixture.example/contact");
    assert.equal(visits, 1, "The destination must not start a click loop");

    await page.setContent('<button class="td-button">Contact Us</button><a>Contact Us</a><a class="td-button">Contact Us today</a><a class="td-button" style="display:none">Contact Us</a>');
    assert.equal((await clickContactUs(page, { timeoutMs: 100 })).state, "not-found");
    assert.equal(visits, 1, "Wrong tags, classes, hidden and partial text must not click");

    await page.setContent('<div id="host"></div><script>setTimeout(() => { document.querySelector("#host").innerHTML = \'<a class="td-button" href="https://fixture.example/delayed">Contact Us</a>\'; }, 150);</script>');
    assert.equal((await clickContactUs(page, { timeoutMs: 2000 })).state, "clicked");
    assert.equal(visits, 2);

    await page.setContent('<a class="td-button" href="https://fixture.example/one">Contact Us</a><a class="td-button" href="https://fixture.example/two">Contact Us</a>');
    assert.equal((await clickContactUs(page)).state, "ambiguous");
    assert.equal(visits, 2);

    await page.setContent('<a class="td-button" href="https://fixture.example/blocked">Contact Us</a><div style="position:fixed;inset:0;background:white"></div>');
    assert.equal((await clickContactUs(page)).state, "failed");
    assert.equal(visits, 2, "A covered link must not be force-clicked");

    const controller = new AbortController();
    await page.setContent('<p>No matching link</p>');
    const cancelled = clickContactUs(page, { signal: controller.signal });
    controller.abort();
    assert.equal((await cancelled).state, "stopped");
    assert.equal(visits, 2);
  } finally { await browser.close(); }
});

test("Contact Us retries by refreshing exactly once, stops after the second wait, and respects cancellation", async () => {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: process.platform === "linux", channel: process.env.BROWSER_CHANNEL || (process.platform === "win32" ? "chrome" : undefined), executablePath: process.env.BROWSER_EXECUTABLE_PATH || undefined });
  try {
    const context = await browser.newContext({ serviceWorkers: "block" });
    let mode = "present", loads = 0;
    await context.route("**/*", async route => {
      loads++;
      const present = mode === "present" || (mode === "appears-on-refresh" && loads === 2);
      await route.fulfill({ status: mode === "reload-error" && loads === 2 ? 503 : 200, contentType: "text/html", body: present ? '<a class="td-button" href="#contact">Contact Us</a>' : "<h1>No matching link</h1>" });
    });
    const page = await context.newPage();
    const progress: string[] = [];
    const options = { timeoutMs: 150, onProgress: (result: { message: string }) => { progress.push(result.message); } };

    await page.goto("https://fixture.example/present");
    assert.equal((await runContactUsAutomation(page, options)).state, "clicked");
    assert.equal(loads, 1, "An immediate match must not refresh");
    assert.equal(progress.length, 0);

    mode = "appears-on-refresh"; loads = 0;
    await page.goto("https://fixture.example/retry");
    assert.equal((await runContactUsAutomation(page, options)).state, "clicked");
    assert.equal(loads, 2, "The missing first match gets exactly one refresh");
    assert.equal(progress.length, 1);

    mode = "missing"; loads = 0;
    await page.goto("https://fixture.example/missing");
    const missing = await runContactUsAutomation(page, options);
    assert.equal(missing.state, "not-found");
    assert.match(missing.message, /two checks.*one refresh/);
    assert.equal(loads, 2, "The second timeout must not trigger another refresh");

    loads = 0;
    await page.goto("https://fixture.example/cancelled");
    const controller = new AbortController();
    assert.equal((await runContactUsAutomation(page, { timeoutMs: 100, signal: controller.signal, onProgress: () => controller.abort() })).state, "stopped");
    assert.equal(loads, 1, "Cancellation before refresh must stop without reloading");

    mode = "reload-error"; loads = 0;
    await page.goto("https://fixture.example/reload-error");
    assert.equal((await runContactUsAutomation(page, options)).state, "not-found");
    assert.equal(loads, 2, "A failed refresh must not be retried again");
  } finally { await browser.close(); }
});


test("Visible exact login tag takes priority and never clicks or refreshes", async () => {
  const browser = await chromium.launch({ headless: true, channel: process.platform === "win32" ? "chrome" : undefined });
  try {
    const page = await browser.newPage();
    await page.setContent('<span class="_tabsLabel_quurd_264"><div class="ui-badge__wrapper">"&#2482;&#2455;&#2439;&#2472;"</div></span><a class="td-button" onclick="window.clicked=true">Contact Us</a>');
    assert.equal((await runContactUsAutomation(page)).state, "login-required");
    assert.equal(await page.evaluate(() => Boolean((window as unknown as { clicked?: boolean }).clicked)), false);
    for (const text of ["Login", " login ", '"LOGIN"']) {
      await page.setContent(`<span class="_tabsLabel_quurd_264"><div class="ui-badge__wrapper">${text}</div></span><a class="td-button" onclick="window.clicked=true">Contact Us</a>`);
      assert.equal((await runContactUsAutomation(page)).state, "login-required");
      assert.equal(await page.evaluate(() => Boolean((window as unknown as { clicked?: boolean }).clicked)), false);
    }
    await page.setContent('<span class="_tabsLabel_quurd_264" hidden><div class="ui-badge__wrapper">Login</div></span>');
    assert.equal((await clickContactUs(page, { timeoutMs: 100 })).state, "not-found");
    await page.setContent('<span class="_tabsLabel_quurd_264"><div class="ui-badge__wrapper">Login help</div></span>');
    assert.equal((await clickContactUs(page, { timeoutMs: 100 })).state, "not-found");
    await page.setContent('<span class="_tabsLabel_quurd_264" hidden><div class="ui-badge__wrapper">&#2482;&#2455;&#2439;&#2472;</div></span>');
    assert.equal((await clickContactUs(page, { timeoutMs: 100 })).state, "not-found");
    await page.setContent('<span class="_tabsLabel_quurd_264"><div class="ui-badge__wrapper">&#2482;&#2455;&#2439;&#2472; help</div></span>');
    assert.equal((await clickContactUs(page, { timeoutMs: 100 })).state, "not-found");
  } finally { await browser.close(); }
});
