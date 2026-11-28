import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { startReflexGame } from "../src/browser/reflex-game.js";

test("Open site clicks all four targets in order once, including in iframes", async () => {
  const browser = await chromium.launch({ headless: true, channel: process.platform === "win32" ? "chrome" : undefined });
  try {
    const page = await browser.newPage();
    await page.route("https://fixture.example/**", route => route.fulfill({ contentType: "text/html", body: `<div class="otherBox">Unrelated</div><div class="ui-tabbar hairline--top-bottom"><div class="ui-tabbar-item" id="item"><div class="specialBox" hidden>Hidden</div></div></div><script>
      window.clicks = 0; window.steps = [];
      setTimeout(() => {
        const el = document.createElement('div'); el.className = 'specialBox'; el.textContent = 'Welcome';
        el.onclick = () => {
          window.clicks++; window.steps.push('specialBox');
          setTimeout(() => {
            const button = document.createElement('div'); button.className = 'ui-button__content';
            const target = document.createElement('div'); target.className = '_redmee-text_gj66p_98'; target.textContent = 'Next';
            target.onclick = () => {
              window.steps.push('second');
              setTimeout(() => {
                const suffix = document.createElement('section'); suffix.className = 'ui-input__suffix';
                const paste = document.createElement('span'); paste.className = 'ui-paste__text'; paste.textContent = 'Paste';
                paste.onclick = async () => {
                  window.pasted = await navigator.clipboard.readText();
                  window.steps.push('paste');
                  setTimeout(() => {
                    const redeem = document.createElement('button'); redeem.id = 'redeemClick';
                    const label = document.createElement('span'); label.className = 'ui-button__text'; label.textContent = 'Redeem'; label.style.pointerEvents = 'none';
                    redeem.disabled = true; setTimeout(() => { redeem.disabled = false; }, 250);
                    redeem.onclick = () => window.steps.push('redeem'); redeem.append(label); document.body.append(redeem);
                    const unrelated = document.createElement('span'); unrelated.className = 'ui-button__text'; unrelated.textContent = 'Other';
                    unrelated.onclick = () => window.steps.push('wrong'); document.body.append(unrelated);
                  }, 150);
                }; suffix.append(paste); document.body.append(suffix);
              }, 150);
            }; button.append(target); document.body.append(button);
          }, 150);
        }; const wrapper = document.createElement('section'); wrapper.append(el); document.querySelector('#item').append(wrapper);
      }, 100);
    </script>` }));
    const progress: string[] = [];
    const action = startReflexGame(page, "https://fixture.example/", "saved test code", { onProgress: message => progress.push(message) });
    await page.goto("https://fixture.example/");
    await Promise.all([action, startReflexGame(page, "https://fixture.example/")]);
    assert.equal(await page.evaluate("window.clicks"), 1);
    await startReflexGame(page, "https://fixture.example/");
    assert.equal(await page.evaluate("window.clicks"), 1);
    assert.deepEqual(await page.evaluate("window.steps"), ["specialBox", "second", "paste", "redeem"]);
    assert.equal(await page.evaluate("window.pasted"), "saved test code");
    assert.equal(progress.length, 8);
    assert.equal(progress[0], "Waiting to click specialBox...");
    assert.equal(progress[7], "redeemClick clicked.");
    const framedPage = await browser.newPage();
    await framedPage.route("https://framed.example/**", route => route.fulfill({ contentType: "text/html", body: `<iframe srcdoc="<div class='specialBox' onclick='this.textContent=42;document.querySelector(&quot;.ui-button__content&quot;).hidden=false'>Play</div><div class='ui-button__content' hidden><div class='_redmee-text_gj66p_98' onclick='this.textContent=43;document.querySelector(&quot;.ui-input__suffix&quot;).hidden=false'>Next</div></div><section class='ui-input__suffix' hidden><span class='ui-paste__text' onclick='this.textContent=44;document.querySelector(&quot;#redeemClick&quot;).hidden=false'>Paste</span></section><button id='redeemClick' hidden onclick='this.querySelector(&quot;span&quot;).textContent=45'><span class='ui-button__text' style='pointer-events:none'>Redeem</span></button>"></iframe>` }));
    await framedPage.goto("https://framed.example/");
    await startReflexGame(framedPage, "https://framed.example/");
    assert.equal(await framedPage.frameLocator("iframe").locator("div.specialBox").innerText(), "42");
    assert.equal(await framedPage.frameLocator("iframe").locator("div._redmee-text_gj66p_98").innerText(), "43");
    assert.equal(await framedPage.frameLocator("iframe").locator("span.ui-paste__text").innerText(), "44");
    assert.equal(await framedPage.frameLocator("iframe").locator("#redeemClick span.ui-button__text").innerText(), "45");
    const otherPage = await browser.newPage();
    await otherPage.route("https://another.example/**", route => route.fulfill({ contentType: "text/html", body: '<div class="ui-tabbar hairline--top-bottom"><div class="ui-tabbar-item"><div class="specialBox">One</div><div class="specialBox">Two</div></div></div>' }));
    await otherPage.goto("https://another.example/");
    await assert.rejects(startReflexGame(otherPage, "https://another.example/"), /Multiple visible/);
  } finally { await browser.close(); }
});
