import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebSocketServer } from "ws";
import { spawnSync } from "node:child_process";
import test from "node:test";
import pg from "pg";
import "dotenv/config";
import { hashPassword, checkPassword, normalizeUsername } from "../src/utils/password.js";
import { browserLifecycle } from "./browser-lifecycle.js";
import { isPrivateAddress, allowedBrowserUrl } from "../src/browser/network.js";

test("browser navigation blocks local, metadata and non-web destinations", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "192.168.1.1", "172.16.0.1", "::1", "fc00::1", "::ffff:127.0.0.1", "::ffff:7f00:1"]) assert.equal(isPrivateAddress(ip), true, ip);
  assert.equal(isPrivateAddress("1.1.1.1"), false);
  assert.equal(isPrivateAddress("2606:4700:4700::1111"), false);
  assert.equal(await allowedBrowserUrl("file:///etc/passwd"), false);
  assert.equal(await allowedBrowserUrl("javascript:alert(1)"), false);
  assert.equal(await allowedBrowserUrl("https://username:password@example.com"), false);
});

test("password hashes are salted and verify correctly", async () => {
  const first = await hashPassword("Test-password-123");
  assert.notEqual(first, await hashPassword("Test-password-123"));
  assert.equal(await checkPassword("Test-password-123", first), true);
  assert.equal(await checkPassword("Wrong-password-123", first), false);
  assert.equal(normalizeUsername(" My.Admin "), "my.admin");
  assert.equal(normalizeUsername("bad name"), null);
});

test("CLI and complete account lifecycle against isolated PostgreSQL schema", { skip: !process.env.DATABASE_URL }, async () => {
  const schema = `auth_test_${randomUUID().replaceAll("-", "")}`;
  const previousDatabaseUrl = process.env.DATABASE_URL;
  // Neon transaction pooling rejects search_path startup options; use its direct endpoint only for isolated tests.
  const connection = new URL(process.env.DATABASE_URL!);
  if (connection.hostname.endsWith(".neon.tech")) connection.hostname = connection.hostname.replace("-pooler.", ".");
  process.env.DATABASE_URL = connection.toString();
  const database = new pg.Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10000 });
  let server: ReturnType<(typeof import("../src/app.js"))["app"]["listen"]> | undefined;
  let appPool: pg.Pool | undefined;
  let schemaCreated = false;
  const previousOptions = process.env.PGOPTIONS;
  const previousBrowserEnv = { dir: process.env.BROWSER_DATA_DIR, key: process.env.BROWSER_STATE_KEY, network: process.env.BROWSER_ALLOW_PRIVATE_NETWORK, nodeEnv: process.env.NODE_ENV };
  const sessionDirectory = await mkdtemp(join(tmpdir(), "browser-automation-test-"));
  process.env.BROWSER_DATA_DIR = sessionDirectory;
  process.env.BROWSER_STATE_KEY = randomBytes(32).toString("hex");
  process.env.BROWSER_ALLOW_PRIVATE_NETWORK = "true";
  process.env.NODE_ENV = "test";
  let closeBrowsers: (() => Promise<void>) | undefined;
  let streams: WebSocketServer | undefined;
  try {
    await database.query(`CREATE SCHEMA "${schema}"`);
    schemaCreated = true;
    process.env.PGOPTIONS = `-c search_path=${schema}`;
    const { pool } = await import("../src/config/database.js");
    appPool = pool;
    const { migrate } = await import("../src/db/migrate.js");
    await migrate(); await migrate();
    const cliArgs = ["--import", "tsx", "src/commands/create-superadmin.ts", "--username", "Test.Root", "--password", "Initial-password-123"];
    const cli = spawnSync(process.execPath, cliArgs, { encoding: "utf8", env: process.env, timeout: 60000 });
    assert.equal(cli.status, 0, cli.stderr);
    const duplicate = spawnSync(process.execPath, cliArgs, { encoding: "utf8", env: process.env, timeout: 60000 });
    assert.equal(duplicate.status, 1);
    const { app } = await import("../src/app.js");
    closeBrowsers = (await import("../src/browser/manager.js")).closeAllBrowsers;
    const { attachBrowserStream } = await import("../src/browser/stream.js");
    server = app.listen(0, "127.0.0.1");
    streams = attachBrowserStream(server);
    await new Promise<void>(resolve => server!.once("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}/api`;
    async function request(path: string, method = "GET", body?: unknown, cookie?: string, origin?: string) {
      return fetch(`${base}/${path}`, { method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}), ...(origin ? { Origin: origin } : {}) }, body: body ? JSON.stringify(body) : undefined });
    }
    async function login(username: string, password: string) {
      const response = await request("auth/login", "POST", { username, password });
      assert.equal(response.status, 200);
      const cookie = response.headers.get("set-cookie");
      assert.ok(cookie?.includes("HttpOnly"));
      assert.ok(cookie.includes("SameSite=Lax"));
      return { cookie: cookie.split(";")[0], user: (await response.json()).user };
    }
    assert.equal((await request("admins")).status, 401);
    assert.equal((await request("auth/login", "POST", { username: "test.root", password: "wrong-password" })).status, 401);
    const root = await login("TEST.ROOT", "Initial-password-123");
    assert.equal(root.user.role, "superadmin");
    const create = await request("admins", "POST", { username: "first.admin", password: "Admin-password-123" }, root.cookie);
    assert.equal(create.status, 201);
    const admin = (await create.json()).admin;
    assert.equal(admin.role, "admin");
    assert.equal(admin.password_hash, undefined);
    assert.equal((await request("admins", "POST", { username: "FIRST.ADMIN", password: "Admin-password-123" }, root.cookie)).status, 409);
    assert.equal((await request("admins", "POST", { username: "bad.role", password: "Admin-password-123", role: "superadmin" }, root.cookie)).status, 400);
    const first = await login("first.admin", "Admin-password-123");
    const second = await login("first.admin", "Admin-password-123");
    assert.equal((await request("automation")).status, 401);
    assert.equal((await request("automation", "GET", undefined, root.cookie)).status, 403);
    assert.equal((await request("automation/start", "POST", undefined, first.cookie)).status, 409);
    assert.equal((await request("automation", "PATCH", { enabled: "yes" }, first.cookie)).status, 400);
    assert.equal((await request("automation", "PATCH", { enabled: true }, first.cookie)).status, 200);
    assert.equal((await request("automation/start", "POST", undefined, first.cookie)).status, 202);
    for (let i = 0; i < 20; i++) {
      const status = (await (await request("automation", "GET", undefined, first.cookie)).json()).automation;
      if (!status.running) { assert.equal(status.enabled, false); assert.equal(status.total, 0); break; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    // Sites belong to an individual admin and are unavailable to superadmins.
    assert.equal((await request("sites")).status, 401);
    assert.equal((await request("sites", "GET", undefined, root.cookie)).status, 403);
    assert.equal((await request("sites", "POST", { name: "Blocked", url: "https://example.com" }, root.cookie)).status, 403);
    const otherCreate = await request("admins", "POST", { username: "other.admin", password: "Other-password-123" }, root.cookie);
    assert.equal(otherCreate.status, 201);
    const other = await login("other.admin", "Other-password-123");
    for (const input of [
      { name: "", url: "https://example.com" },
      { name: "   ", url: "https://example.com" },
      { name: "a".repeat(101), url: "https://example.com" },
      { name: "Invalid", url: "javascript:alert(1)" },
      { name: "Invalid", url: "ftp://example.com" },
      { name: "Invalid", url: "https://username:password@example.com" },
      { name: "Invalid", url: "not-a-url" },
    ]) assert.equal((await request("sites", "POST", input, first.cookie)).status, 400);
    const createSite = await request("sites", "POST", { name: " My store ", url: "https://EXAMPLE.com", owner_id: other.user.id }, first.cookie);
    assert.equal(createSite.status, 201);
    const site = (await createSite.json()).site;
    assert.equal(site.name, "My store");
    assert.equal(site.url, "https://example.com/");
    assert.equal((await pool.query("SELECT owner_id FROM sites WHERE id = $1", [site.id])).rows[0].owner_id, admin.id);
    assert.equal((await request("sites", "POST", { name: "Duplicate", url: "https://example.com/" }, first.cookie)).status, 409);
    assert.equal((await request("sites", "POST", { name: "Other owner's site", url: "https://example.com/" }, other.cookie)).status, 201);
    assert.equal((await (await request("sites", "GET", undefined, first.cookie)).json()).sites.length, 1);
    assert.equal((await (await request("sites", "GET", undefined, other.cookie)).json()).sites.length, 1);
    assert.equal((await request(`sites/${site.id}`, "PATCH", { name: "Forbidden", url: "https://changed.example.com" }, root.cookie)).status, 403);
    assert.equal((await request(`sites/${site.id}`, "DELETE", undefined, root.cookie)).status, 403);
    assert.equal((await request(`sites/${site.id}`, "PATCH", { name: "Forbidden", url: "https://changed.example.com" }, other.cookie)).status, 404);
    assert.equal((await request(`sites/${site.id}`, "DELETE", undefined, other.cookie)).status, 404);
    assert.equal((await request("sites/not-a-uuid", "DELETE", undefined, first.cookie)).status, 400);
    assert.equal((await request(`sites/${randomUUID()}`, "DELETE", undefined, first.cookie)).status, 404);
    assert.equal((await request(`sites/${site.id}`, "PATCH", { name: "Invalid", url: "data:text/html,test" }, first.cookie)).status, 400);
    const updateSite = await request(`sites/${site.id}`, "PATCH", { name: "Updated store", url: "https://example.com/store", owner_id: other.user.id }, first.cookie);
    assert.equal(updateSite.status, 200);
    const updatedSite = (await updateSite.json()).site;
    assert.equal(updatedSite.name, "Updated store");
    assert.equal(updatedSite.url, "https://example.com/store");
    assert.equal(updatedSite.created_at, site.created_at);
    assert.ok(new Date(updatedSite.updated_at) >= new Date(site.updated_at));
    const extraSite = await request("sites", "POST", { name: "Extra site", url: "https://extra.example.com" }, first.cookie);
    assert.equal(extraSite.status, 201);
    const extraId = (await extraSite.json()).site.id;
    assert.equal((await request(`sites/${extraId}`, "PATCH", { name: "Duplicate edit", url: "https://example.com/store" }, first.cookie)).status, 409);
    assert.equal((await request(`sites/${extraId}`, "DELETE", undefined, first.cookie)).status, 200);
    assert.equal((await pool.query("SELECT id FROM sites WHERE id = $1", [extraId])).rowCount, 0);
    const browserTest = await browserLifecycle(request, base, first.cookie, other.cookie, root.cookie);
    assert.equal((await request("auth/change-username", "POST", { username: "anonymous" })).status, 401);
    for (const username of ["ab", "bad name", "a".repeat(41), null]) {
      assert.equal((await request("auth/change-username", "POST", { username }, first.cookie)).status, 400);
    }
    assert.equal((await request("auth/change-username", "POST", { username: "TEST.ROOT" }, first.cookie)).status, 409);
    assert.equal((await request("auth/change-username", "POST", { username: "FIRST.ADMIN" }, root.cookie)).status, 409);
    assert.equal((await request("auth/change-username", "POST", { username: "FIRST.ADMIN" }, first.cookie)).status, 200);
    const renameRoot = await request("auth/change-username", "POST", { username: " ROOT.RENAMED " }, root.cookie);
    assert.equal(renameRoot.status, 200);
    assert.equal((await renameRoot.json()).user.username, "root.renamed");
    assert.equal((await request("auth/login", "POST", { username: "test.root", password: "Initial-password-123" })).status, 401);
    assert.equal((await login("root.renamed", "Initial-password-123")).user.id, root.user.id);
    const renameAdmin = await request("auth/change-username", "POST", { username: " ADMIN.RENAMED ", userId: root.user.id, role: "superadmin" }, first.cookie);
    assert.equal(renameAdmin.status, 200);
    const renamed = (await renameAdmin.json()).user;
    assert.equal(renamed.username, "admin.renamed");
    assert.equal(renamed.id, admin.id);
    assert.equal(renamed.role, "admin");
    assert.equal(renamed.password_hash, undefined);
    assert.equal((await (await request("auth/me", "GET", undefined, second.cookie)).json()).user.username, "admin.renamed");
    assert.equal((await (await request("auth/me", "GET", undefined, root.cookie)).json()).user.username, "root.renamed");
    assert.equal((await request("auth/login", "POST", { username: "first.admin", password: "Admin-password-123" })).status, 401);
    assert.equal((await login("admin.renamed", "Admin-password-123")).user.id, admin.id);
    const race = await Promise.all([
      request("auth/change-username", "POST", { username: "shared.name" }, root.cookie),
      request("auth/change-username", "POST", { username: "SHARED.NAME" }, first.cookie),
    ]);
    assert.deepEqual(race.map(response => response.status).sort(), [200, 409]);
    assert.equal((await pool.query("SELECT id FROM users WHERE username = 'shared.name'")).rowCount, 1);
    assert.equal((await request("auth/change-username", "POST", { username: "test.root" }, root.cookie)).status, 200);
    assert.equal((await request("auth/change-username", "POST", { username: "first.admin" }, first.cookie)).status, 200);
    assert.equal((await request("auth/me", "GET", undefined, first.cookie)).status, 200);
    assert.equal((await request("admins", "GET", undefined, first.cookie)).status, 403);
    assert.equal((await request("admins", "POST", { username: "no.access", password: "Password-123" }, first.cookie)).status, 403);
    assert.equal((await request(`admins/${admin.id}`, "DELETE", undefined, first.cookie)).status, 403);
    assert.equal((await request(`admins/${root.user.id}`, "DELETE", undefined, root.cookie)).status, 404);
    assert.equal((await request(`admins/${admin.id}`, "DELETE", undefined, root.cookie, "https://untrusted.example")).status, 403);
    assert.equal((await request("auth/change-password", "POST", { currentPassword: "wrong-password", newPassword: "New-password-456" }, first.cookie)).status, 400);
    const change = await request("auth/change-password", "POST", { currentPassword: "Admin-password-123", newPassword: "New-password-456" }, first.cookie);
    assert.equal(change.status, 200);
    assert.equal((await request("auth/me", "GET", undefined, second.cookie)).status, 401);
    assert.equal((await request("auth/login", "POST", { username: "first.admin", password: "Admin-password-123" })).status, 401);
    const changed = await login("first.admin", "New-password-456");
    assert.equal((await request("auth/logout", "POST", {}, changed.cookie)).status, 200);
    assert.equal((await request("auth/me", "GET", undefined, changed.cookie)).status, 401);
    const beforeDelete = await login("first.admin", "New-password-456");
    assert.equal((await request(`admins/${admin.id}`, "DELETE", undefined, root.cookie)).status, 200);
    assert.equal((await pool.query("SELECT id FROM users WHERE id = $1", [admin.id])).rowCount, 0);
    assert.equal((await pool.query("SELECT id FROM auth_sessions WHERE user_id = $1", [admin.id])).rowCount, 0);
    assert.equal((await pool.query("SELECT id FROM sites WHERE owner_id = $1", [admin.id])).rowCount, 0);
    assert.equal((await pool.query("SELECT id FROM site_accounts WHERE id = $1", [browserTest.retainedAccountId])).rowCount, 0);
    await assert.rejects(readFile(join(sessionDirectory, `${browserTest.retainedAccountId}.enc`)), { code: "ENOENT" });
    assert.equal((await request("auth/me", "GET", undefined, beforeDelete.cookie)).status, 401);
    assert.equal((await request("auth/login", "POST", { username: "first.admin", password: "New-password-456" })).status, 401);
    assert.equal((await request("admins", "GET", undefined, root.cookie)).status, 200);
  } finally {
    if (streams) { for (const client of streams.clients) client.terminate(); streams.close(); }
    if (closeBrowsers) await closeBrowsers();
    server?.closeAllConnections();
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    if (appPool) await appPool.end();
    if (schemaCreated) await database.query(`DROP SCHEMA "${schema}" CASCADE`);
    await database.end();
    if (previousOptions === undefined) delete process.env.PGOPTIONS;
    else process.env.PGOPTIONS = previousOptions;
    process.env.DATABASE_URL = previousDatabaseUrl;
    for (const [name, value] of Object.entries({ BROWSER_DATA_DIR: previousBrowserEnv.dir, BROWSER_STATE_KEY: previousBrowserEnv.key, BROWSER_ALLOW_PRIVATE_NETWORK: previousBrowserEnv.network, NODE_ENV: previousBrowserEnv.nodeEnv })) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    // This is the exact temporary directory returned by mkdtemp above.
    if (!sessionDirectory.startsWith(join(tmpdir(), "browser-automation-test-"))) throw new Error("Unexpected test cleanup path");
    await rm(sessionDirectory, { recursive: true, force: true });
  }
});
