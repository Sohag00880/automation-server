import assert from "node:assert/strict";
import test from "node:test";
import { AutomationRunner, type QueueAccount } from "../src/automation/runner.js";

const accounts: QueueAccount[] = [
  { id: "a1", site_id: "a", site_name: "Site A", username: "one" },
  { id: "a2", site_id: "a", site_name: "Site A", username: "two" },
  { id: "b1", site_id: "b", site_name: "Site B", username: "three" },
];
async function finished(runner: AutomationRunner, owner = "owner") {
  for (let i = 0; i < 100 && runner.status(owner).running; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(runner.status(owner).running, false);
}

test("Start now runs sites/accounts sequentially, continues after login-required, and switches off", async () => {
  const visits: string[] = []; let active = 0, maxActive = 0;
  const runner = new AutomationRunner({
    list: async () => accounts,
    execute: async (_owner, account) => {
      active++; maxActive = Math.max(active, maxActive); visits.push(account.id);
      await new Promise(resolve => setTimeout(resolve, 10)); active--;
      return { state: account.id === "a2" ? "login-required" : "completed", message: "Finished and closed" };
    },
  });
  assert.throws(() => runner.start("owner"), /Turn automation on/);
  await runner.enable("owner", true);
  assert.deepEqual(visits, [], "Enabling alone must not run a job");
  runner.start("owner");
  assert.throws(() => runner.start("owner"), /already running/);
  await finished(runner);
  assert.deepEqual(visits, ["a1", "a2", "b1"]);
  assert.equal(maxActive, 1);
  assert.equal(runner.status("owner").enabled, false);
  assert.equal(runner.status("owner").processed, 3);
  assert.equal(runner.status("owner").results[1].state, "login-required");
});

test("Switch off aborts and awaits the current account, never starts the next, and isolates owners", async () => {
  const visits: string[] = []; let cleaned = false;
  const runner = new AutomationRunner({ list: async () => accounts, execute: async (_owner, account, signal) => {
    visits.push(account.id);
    await new Promise<void>(resolve => { signal.addEventListener("abort", () => resolve(), { once: true }); if (signal.aborted) resolve(); });
    await new Promise(resolve => setTimeout(resolve, 10)); cleaned = true;
    return { state: "completed", message: "Closed" };
  } });
  await runner.enable("owner", true); runner.start("owner");
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(runner.status("other").running, false);
  await runner.enable("other", true);
  assert.equal(runner.status("owner").enabled, true);
  const stopping = runner.enable("owner", false);
  assert.equal(runner.status("owner").stopping, true);
  await assert.rejects(runner.enable("owner", true), /Wait/);
  await stopping;
  assert.equal(cleaned, true);
  assert.deepEqual(visits, ["a1"]);
  assert.equal(runner.status("owner").enabled, false);
  assert.equal(runner.status("other").enabled, true);
  await runner.shutdown();
  assert.equal(runner.status("other").enabled, false);
});

test("Empty queues, load failures, cleanup failures and stopping during preparation turn off safely", async () => {
  const empty = new AutomationRunner({ list: async () => [], execute: async () => { throw new Error("Must not run"); } });
  await empty.enable("owner", true); empty.start("owner"); await finished(empty);
  assert.match(empty.status("owner").message, /No accounts/);
  const failed = new AutomationRunner({ list: async () => { throw new Error("DB down"); }, execute: async () => { throw new Error(); } });
  await failed.enable("owner", true); failed.start("owner"); await finished(failed);
  assert.equal(failed.status("owner").enabled, false);
  const visits: string[] = [];
  const cleanup = new AutomationRunner({ list: async () => accounts, execute: async (_owner, account) => { visits.push(account.id); throw new Error("Cannot close"); } });
  await cleanup.enable("owner", true); cleanup.start("owner"); await finished(cleanup);
  assert.deepEqual(visits, ["a1"]);
  assert.match(cleanup.status("owner").message, /safely saved and closed/);
  let resolveList!: (items: QueueAccount[]) => void;
  const preparing = new AutomationRunner({ list: () => new Promise(resolve => { resolveList = resolve; }), execute: async () => { throw new Error("Must not run"); } });
  await preparing.enable("owner", true); preparing.start("owner");
  await new Promise(resolve => setTimeout(resolve, 5));
  const stop = preparing.enable("owner", false); resolveList(accounts); await stop;
  assert.equal(preparing.status("owner").processed, 0);
});

test("History writes precede the next account; stop and persistence failures are recorded safely", async () => {
  const events: string[] = [];
  const runner = new AutomationRunner({
    list: async () => accounts,
    execute: async (_owner, account) => { events.push(`execute:${account.id}`); return { state: "completed", message: "Done" }; },
    history: {
      begin: async owner => { events.push(`begin:${owner}`); return "run"; },
      queue: async (_id, total) => { events.push(`queue:${total}`); },
      result: async (_id, account, _outcome, position) => { events.push(`save:${account.id}:${position}`); },
      finish: async (_id, state) => { events.push(`finish:${state}`); },
    },
  });
  await runner.enable("owner", true); runner.start("owner"); await finished(runner);
  assert.deepEqual(events, ["begin:owner", "queue:3", "execute:a1", "save:a1:0", "execute:a2", "save:a2:1", "execute:b1", "save:b1:2", "finish:completed"]);
  let executed = false;
  const failure = new AutomationRunner({ list: async () => accounts, execute: async () => { executed = true; return { state: "completed", message: "Done" }; }, history: {
    begin: async () => { throw new Error("Database offline"); }, queue: async () => {}, result: async () => {}, finish: async () => {},
  } });
  await failure.enable("owner", true); failure.start("owner"); await finished(failure);
  assert.equal(executed, false);
  assert.equal(failure.status("owner").enabled, false);
  assert.match(failure.status("owner").message, /history could not be saved/);
  let savedState = "", finalState = "";
  const stopped = new AutomationRunner({ list: async () => accounts, execute: async (_owner, _account, signal) => {
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    return { state: "failed", message: "Cancelled" };
  }, history: { begin: async () => "run", queue: async () => {}, result: async (_id, _account, outcome) => { savedState = outcome.state; }, finish: async (_id, state) => { finalState = state; } } });
  await stopped.enable("owner", true); stopped.start("owner");
  await new Promise(resolve => setTimeout(resolve, 5)); await stopped.enable("owner", false);
  assert.equal(savedState, "stopped"); assert.equal(finalState, "stopped");
});
