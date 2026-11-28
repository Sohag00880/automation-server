export function matchesSiteDomain(value, siteUrl) {
    try {
        const target = new URL(value);
        return ["http:", "https:"].includes(target.protocol) && target.hostname === new URL(siteUrl).hostname;
    }
    catch {
        return false;
    }
}
// Request routing alone does not intercept every hop of an HTTP redirect chain.
// Inspect main-document redirect responses before Chrome follows Location.
export async function installDomainLock(context, getSiteUrl, onBlocked) {
    const guards = new WeakMap();
    const report = (target) => {
        const host = new URL(getSiteUrl()).hostname;
        let attempted = "another domain";
        try {
            attempted = new URL(target).hostname || attempted;
        }
        catch { /* No URL details are exposed. */ }
        const message = `Navigation blocked: this browser is locked to ${host}. The website tried to open ${attempted}.`;
        onBlocked(message);
        return message;
    };
    function prepare(page) {
        let pending = guards.get(page);
        if (!pending) {
            pending = (async () => {
                const protocol = await context.newCDPSession(page);
                const { frameTree } = await protocol.send("Page.getFrameTree");
                protocol.on("Fetch.requestPaused", event => {
                    const location = event.responseHeaders?.find(header => header.name.toLowerCase() === "location")?.value;
                    let target;
                    if (event.frameId === frameTree.frame.id && event.responseStatusCode && event.responseStatusCode >= 300 && event.responseStatusCode < 400 && location) {
                        try {
                            target = new URL(location, event.request.url).href;
                        }
                        catch {
                            target = location;
                        }
                    }
                    if (target && !matchesSiteDomain(target, getSiteUrl())) {
                        const message = report(target);
                        const escaped = message.replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
                        const body = Buffer.from(`<!doctype html><html><meta charset="utf-8"><title>Navigation blocked</title><body><h1>Navigation blocked</h1><p>${escaped}</p><p>This notice is from Browser Automation. The redirected website was not opened.</p></body></html>`).toString("base64");
                        // Finish at the original hostname with a clear local notice. Aborting
                        // would let Chrome commit an error page at the attempted URL.
                        void protocol.send("Fetch.fulfillRequest", { requestId: event.requestId, responseCode: 200, responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }, { name: "Cache-Control", value: "no-store" }], body }).catch(() => { });
                    }
                    else {
                        void protocol.send("Fetch.continueRequest", { requestId: event.requestId }).catch(() => { });
                    }
                });
                await protocol.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Response" }] });
            })();
            guards.set(page, pending);
        }
        return pending;
    }
    context.on("page", page => {
        void prepare(page).catch(() => {
            if (!page.isClosed()) {
                onBlocked("Navigation stopped because the site's domain lock could not be initialized.");
                void page.close().catch(() => { });
            }
        });
    });
    await Promise.all(context.pages().map(prepare));
    await context.route("**/*", async (route) => {
        const request = route.request();
        if (request.isNavigationRequest()) {
            try {
                const frame = request.frame();
                if (!frame.parentFrame()) {
                    if (!matchesSiteDomain(request.url(), getSiteUrl())) {
                        report(request.url());
                        await route.fulfill({ status: 204 });
                        return;
                    }
                    await prepare(frame.page());
                }
            }
            catch {
                // Early popup navigation may not have an inspectable frame yet. Fail closed.
                onBlocked("Navigation stopped because the browser could not verify the popup's domain.");
                await route.fulfill({ status: 204 });
                return;
            }
        }
        await route.fallback();
    });
}
