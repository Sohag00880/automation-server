import { matchesSiteDomain } from "./domain-lock.js";
const completedSteps = new WeakMap();
const steps = [
    ["div.specialBox", "specialBox"],
    ["div.ui-button__content div._redmee-text_gj66p_98", "_redmee-text_gj66p_98"],
    ["section.ui-input__suffix span.ui-paste__text", "ui-paste__text"],
    ["button#redeemClick:has(span.ui-button__text)", "redeemClick"],
];
const attempts = new WeakMap();
export function startReflexGame(page, savedAddress, clipboardText, options = {}) {
    const previous = attempts.get(page);
    if (previous)
        return previous;
    const task = (async () => {
        await page.waitForURL(url => matchesSiteDomain(url.href, savedAddress), { timeout: 25000, waitUntil: "domcontentloaded" });
        for (let index = completedSteps.get(page) ?? 0; index < steps.length; index++) {
            const [selector, label] = steps[index];
            options.onProgress?.(`Waiting to click ${label}...`);
            await clickVisibleTarget(page, savedAddress, selector, label, index === 2 && clipboardText !== undefined ? clipboardText : undefined);
            completedSteps.set(page, index + 1);
            options.onProgress?.(`${label} clicked.`);
        }
        return { message: "specialBox, _redmee-text_gj66p_98, ui-paste__text and redeemClick ui-button__text clicked once in order." };
    })();
    attempts.set(page, task);
    void task.catch(() => { if (attempts.get(page) === task)
        attempts.delete(page); });
    return task;
}
async function clickVisibleTarget(page, savedAddress, selector, label, clipboardText) {
    const deadline = Date.now() + 20000;
    let found = false;
    while (Date.now() < deadline && !page.isClosed()) {
        if (!matchesSiteDomain(page.url(), savedAddress))
            throw Object.assign(new Error("The browser is no longer on the saved site's domain."), { status: 403 });
        const candidates = [];
        // Sites can wrap the tabbar in extra elements or render it inside an iframe.
        for (const frame of page.frames()) {
            if (frame.isDetached())
                continue;
            try {
                const boxes = frame.locator(selector);
                const count = await boxes.count();
                found ||= count > 0;
                for (let index = 0; index < count; index++) {
                    const box = boxes.nth(index);
                    if (await box.isVisible())
                        candidates.push(box);
                }
            }
            catch (error) {
                if (!frame.isDetached())
                    throw error;
            }
        }
        if (candidates.length > 1)
            throw Object.assign(new Error(`Multiple visible ${label} elements found. Click stopped.`), { status: 409 });
        if (candidates.length === 1) {
            if (clipboardText !== undefined) {
                const frame = await candidates[0].elementHandle().then(handle => handle?.ownerFrame());
                if (!frame)
                    throw Object.assign(new Error("Paste frame is no longer available."), { status: 409 });
                try {
                    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(frame.url() === "about:srcdoc" ? page.url() : frame.url()).origin });
                    await frame.evaluate(async (text) => { await navigator.clipboard.writeText(text); }, clipboardText);
                }
                catch {
                    throw Object.assign(new Error("Could not copy the saved text to the site browser clipboard."), { status: 409 });
                }
            }
            try {
                await candidates[0].click({ timeout: Math.max(1, deadline - Date.now()) });
            }
            catch {
                const reason = await candidates[0].evaluate(element => {
                    if (element.matches(":disabled") || element.closest('[aria-disabled="true"]')) {
                        return "is disabled. Check that the required code/input was filled successfully after Paste.";
                    }
                    const rect = element.getBoundingClientRect();
                    if (!rect.width || !rect.height || !element.checkVisibility())
                        return "is no longer visible.";
                    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
                    if (hit && hit !== element && !element.contains(hit))
                        return `is covered by ${hit.tagName.toLowerCase()}.`;
                    return "did not become ready to receive a click within 20 seconds.";
                }).catch(() => "disappeared or the page changed before it could be clicked.");
                throw Object.assign(new Error(`${label} ${reason}`), { status: 409 });
            }
            return;
        }
        await page.waitForTimeout(200);
    }
    throw Object.assign(new Error(found
        ? `${label} exists but is hidden or has no visible size.`
        : `No ${label} was found in the page or its iframes within 20 seconds.`), { status: 409 });
}
