export type QueueAccount = { id: string; site_id: string; site_name: string; username: string };
export type AccountOutcome = { state: "completed" | "login-required" | "failed" | "skipped" | "stopped"; message: string; halt?: boolean };
export type RunOptions = { siteIds?: string[]; scheduledFor?: string };
export type AutomationStatus = {
  enabled: boolean; running: boolean; stopping: boolean; total: number; processed: number;
  current: QueueAccount | null; message: string;
  results: (QueueAccount & AccountOutcome)[];
};
type Dependencies = {
  list: (ownerId: string, siteIds?: string[]) => Promise<QueueAccount[]>;
  execute: (ownerId: string, account: QueueAccount, signal: AbortSignal) => Promise<AccountOutcome>;
  history?: {
    begin: (ownerId: string, options?: RunOptions) => Promise<string>;
    queue: (id: string, total: number) => Promise<void>;
    result: (id: string, account: QueueAccount, outcome: AccountOutcome, position: number) => Promise<void>;
    finish: (id: string, state: "completed" | "stopped" | "failed", message: string) => Promise<void>;
  };
};
type Run = { status: AutomationStatus; controller?: AbortController; task?: Promise<void> };
const initial = (): AutomationStatus => ({ enabled: false, running: false, stopping: false, total: 0, processed: 0, current: null, message: "Automation is off.", results: [] });

// One server-side sequential run per owner. Browser/device connections do not
// drive this queue. On a server restart it intentionally returns to off.
export class AutomationRunner {
  private runs = new Map<string, Run>();
  constructor(private dependencies: Dependencies) {}
  status(ownerId: string): AutomationStatus {
    const status = this.runs.get(ownerId)?.status ?? initial();
    return { ...status, current: status.current ? { ...status.current } : null, results: status.results.map(item => ({ ...item })) };
  }
  async enable(ownerId: string, enabled: boolean) {
    let run = this.runs.get(ownerId);
    if (!run) { run = { status: initial() }; this.runs.set(ownerId, run); }
    if (enabled) {
      if (run.status.stopping) throw Object.assign(new Error("Wait for the current run to stop."), { status: 409 });
      run.status.enabled = true;
      if (!run.status.running) run.status.message = "Ready. Choose Start now.";
    } else {
      run.status.enabled = false;
      if (run.status.running) {
        run.status.stopping = true; run.status.message = "Stopping and saving the current account...";
        run.controller?.abort();
        await run.task;
      } else run.status.message = "Automation is off.";
    }
    return this.status(ownerId);
  }
  start(ownerId: string, options: RunOptions = {}) {
    const run = this.runs.get(ownerId);
    if (!run?.status.enabled) throw Object.assign(new Error("Turn automation on first."), { status: 409 });
    if (run.status.running) throw Object.assign(new Error("Automation is already running."), { status: 409 });
    run.status = { ...initial(), enabled: true, running: true, message: "Preparing your sites and accounts..." };
    run.controller = new AbortController();
    run.task = this.work(ownerId, run, run.controller.signal, options);
    return this.status(ownerId);
  }
  async wait(ownerId: string) { await this.runs.get(ownerId)?.task; }
  private async work(ownerId: string, run: Run, signal: AbortSignal, options: RunOptions) {
    let historyId: string | undefined;
    let finalState: "completed" | "stopped" | "failed" = "completed";
    try {
      historyId = await this.dependencies.history?.begin(ownerId, options);
      const accounts = await this.dependencies.list(ownerId, options.siteIds);
      run.status.total = accounts.length;
      if (historyId) await this.dependencies.history!.queue(historyId, accounts.length);
      for (const account of accounts) {
        if (signal.aborted) break;
        run.status.current = account;
        run.status.message = `Running ${account.site_name} / ${account.username}`;
        let outcome: AccountOutcome;
        try { outcome = await this.dependencies.execute(ownerId, account, signal); }
        catch { outcome = { state: "failed", message: "Automation stopped: this account could not be safely saved and closed. Check its browser before retrying.", halt: true }; }
        if (signal.aborted && !outcome.halt) outcome = { state: "stopped", message: "Stopped by you. No further accounts opened." };
        if (historyId) await this.dependencies.history!.result(historyId, account, outcome, run.status.processed);
        run.status.processed++;
        run.status.results.push({ ...account, ...outcome });
        // Keep progress bounded for large workspaces.
        if (run.status.results.length > 100) run.status.results.shift();
        if (outcome.halt) { finalState = "failed"; run.status.message = outcome.message; return; }
        if (signal.aborted) break;
      }
      run.status.message = signal.aborted ? "Automation stopped. No further accounts will open." : accounts.length ? "All queued accounts finished. Automation is off." : "No accounts to run. Add an account to a site first.";
    } catch { finalState = "failed"; run.status.message = "Automation stopped because its queue or history could not be saved. Please retry."; }
    finally {
      if (signal.aborted && finalState !== "failed") finalState = "stopped";
      if (historyId) {
        try { await this.dependencies.history!.finish(historyId, finalState, run.status.message); }
        catch { run.status.message = "Automation ended, but its final history status could not be saved."; }
      }
      run.status.enabled = false; run.status.running = false; run.status.stopping = false; run.status.current = null;
      run.controller = undefined;
    }
  }
  async shutdown() { await Promise.all([...this.runs.keys()].map(ownerId => this.enable(ownerId, false))); }
}
