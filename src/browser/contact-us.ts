import type { Page } from "playwright-core";

export type ContactUsResult = {
  state: "checking" | "clicked" | "not-found" | "ambiguous" | "stopped" | "failed" | "login-required";
  message: string;
};

export async function hasLoginOption(page: Page): Promise<boolean> {
  return await page.locator('span._tabsLabel_quurd_264 div.ui-badge__wrapper:visible')
    .filter({ hasText: /^\s*["“”]?\s*(?:লগইন|Login)\s*["“”]?\s*$/i }).count() > 0;
}

export async function clickContactUs(page: Page, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<ContactUsResult> {
  const deadline = Date.now() + (options.timeoutMs ?? 20000);
  const stopped = (): ContactUsResult => ({ state: "stopped", message: "Contact Us automation stopped. You can continue using the browser manually." });
  try {
    while (Date.now() < deadline) {
      if (options.signal?.aborted || page.isClosed()) return stopped();
      if (await hasLoginOption(page)) return { state: "login-required", message: "Login required. Open this account to sign in manually." };
      const links = page.locator('div._receive-btn_n102k_124 p:visible').filter({ hasText: /^\s*(খোলা|open)\s*$/i });
      const count = await links.count();
      if (count > 1) return { state: "ambiguous", message: "Multiple matching Contact Us links found. Automation stopped without clicking." };
      if (count === 1) {
        if (options.signal?.aborted) return stopped();
        await links.click({ timeout: 2000 });
        // A click is dispatched once only. The destination is not scanned again.
        await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
        return { state: "clicked", message: "Contact Us link clicked once. Automation finished." };
      }
      await page.waitForTimeout(Math.min(200, Math.max(0, deadline - Date.now())));
    }
    return { state: "not-found", message: "No visible Contact Us link found within 20 seconds. Automation stopped; the browser remains available." };
  } catch {
    if (options.signal?.aborted || page.isClosed()) return stopped();
    return { state: "failed", message: "Contact Us link could not be clicked. Automation stopped without retrying." };
  }
}

export async function runContactUsAutomation(page: Page, options: { signal?: AbortSignal; timeoutMs?: number; onProgress?: (progress: ContactUsResult) => void } = {}): Promise<ContactUsResult> {
  const first = await clickContactUs(page, options);
  if (first.state !== "not-found") return first;
  const cancelled = (): ContactUsResult => ({ state: "stopped", message: "Contact Us automation stopped. You can continue using the browser manually." });
  if (options.signal?.aborted || page.isClosed()) return cancelled();

  const seconds = (options.timeoutMs ?? 20000) / 1000;
  options.onProgress?.({ state: "checking", message: `Contact Us not found. Refreshing once, then checking for up to ${seconds} more seconds...` });
  if (options.signal?.aborted || page.isClosed()) return cancelled();
  try {
    const response = await page.reload({ waitUntil: "domcontentloaded", timeout: 25000 });
    if (options.signal?.aborted || page.isClosed()) return cancelled();
    if (!response || response.status() >= 400) return { state: "not-found", message: "Contact Us was not found and the one refresh attempt did not load successfully. Automation ended." };
  } catch {
    if (options.signal?.aborted || page.isClosed()) return cancelled();
    return { state: "not-found", message: "Contact Us was not found and the one refresh attempt failed. Automation ended." };
  }

  const second = await clickContactUs(page, options);
  if (second.state === "not-found") return { state: "not-found", message: `Contact Us not found after two checks of up to ${seconds} seconds and one refresh. Automation ended.` };
  return second;
}
