import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import "dotenv/config";
import { encryptAccountPassword, decryptAccountPassword, validSitePassword, publicSiteAccount } from "../src/utils/site-credentials.js";

test("Account password encryption uses unique IVs and account binding; missing, changed and tampered keys fail safely", () => {
  const previous = process.env.BROWSER_STATE_KEY;
  try {
    process.env.BROWSER_STATE_KEY = randomBytes(32).toString("hex");
    const id = randomUUID(), password = "  fixture-Pass!#123  ";
    const first = encryptAccountPassword(id, password);
    assert.notEqual(first, encryptAccountPassword(id, password));
    assert.equal(decryptAccountPassword(id, first), password);
    assert.equal(first.includes(password), false);
    assert.throws(() => decryptAccountPassword(randomUUID(), first), /could not be decrypted/);
    const tampered = Buffer.from(first.slice(3), "base64"); tampered[tampered.length - 1] ^= 1;
    assert.throws(() => decryptAccountPassword(id, `v1:${tampered.toString("base64")}`), /could not be decrypted/);
    assert.equal(decryptAccountPassword(id, null), null);
    const publicAccount = publicSiteAccount({ id, owner_id: "private", username: "fixture", password_encrypted: first });
    assert.deepEqual(publicAccount, { id, username: "fixture", has_password: true });
    process.env.BROWSER_STATE_KEY = randomBytes(32).toString("hex");
    assert.throws(() => decryptAccountPassword(id, first), /could not be decrypted/);
    delete process.env.BROWSER_STATE_KEY;
    assert.throws(() => encryptAccountPassword(id, password), /Configure BROWSER_STATE_KEY/);
    assert.equal(validSitePassword(""), true); assert.equal(validSitePassword("x".repeat(1024)), true);
    assert.equal(validSitePassword("x".repeat(1025)), false); assert.equal(validSitePassword(123), false); assert.equal(validSitePassword("a\0b"), false);
  } finally { if (previous === undefined) delete process.env.BROWSER_STATE_KEY; else process.env.BROWSER_STATE_KEY = previous; }
});

test("Site account credentials API encrypts saved passwords, restricts reads/edits, preserves blank edits and deletes data", { skip: !process.env.DATABASE_URL }, async () => {
  const schema = `credentials_test_${randomUUID().replaceAll("-", "")}`;
  const previous = { url: process.env.DATABASE_URL, options: process.env.PGOPTIONS, key: process.env.BROWSER_STATE_KEY, jwt: process.env.JWT_SECRET };
  const connection = new URL(process.env.DATABASE_URL!);
  if (connection.hostname.endsWith(".neon.tech")) connection.hostname = connection.hostname.replace("-pooler.", ".");
  process.env.DATABASE_URL = connection.toString();
  process.env.BROWSER_STATE_KEY = randomBytes(32).toString("hex");
  process.env.JWT_SECRET = randomBytes(48).toString("hex");
  const database = new pg.Pool({ connectionString: connection.toString(), connectionTimeoutMillis: 10000 });
  let created = false, appPool: pg.Pool | undefined;
  let server: ReturnType<(typeof import("../src/app.js"))["app"]["listen"]> | undefined;
  try {
    await database.query(`CREATE SCHEMA "${schema}"`); created = true;
    process.env.PGOPTIONS = `-c search_path=${schema}`;
    const { pool } = await import("../src/config/database.js"); appPool = pool;
    await (await import("../src/db/migrate.js")).migrate();
    const { signAccessToken } = await import("../src/utils/jwt.js");
    const owner = randomUUID(), other = randomUUID(), root = randomUUID();
    await pool.query("INSERT INTO users(id,username,password_hash,role) VALUES($1,'credentials.admin','fixture','admin'),($2,'other.admin','fixture','admin'),($3,'root.admin','fixture','superadmin')", [owner, other, root]);
    const cookies: string[] = [];
    for (const userId of [owner, other, root]) {
      const session = randomUUID();
      await pool.query("INSERT INTO auth_sessions(id,user_id,expires_at) VALUES($1,$2,now()+interval '1 hour')", [session, userId]);
      cookies.push(`session=${signAccessToken(userId, session)}`);
    }
    const site = randomUUID();
    await pool.query("INSERT INTO sites(id,owner_id,name,url) VALUES($1,$2,'Credentials fixture','https://hospital.example/')", [site, owner]);
    const { app } = await import("../src/app.js"); server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server!.once("listening", resolve));
    const address = server.address(); assert.ok(address && typeof address !== "string");
    async function request(path: string, method = "GET", body?: unknown, cookie = cookies[0]) {
      return fetch(`http://127.0.0.1:${address.port}/api/${path}`, { method, headers: { Cookie: cookie, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    }
    const added = await request(`sites/${site}/accounts`, "POST", { username: "doctor", password: "fixture-password" });
    assert.equal(added.status, 201); const account = (await added.json()).account;
    assert.equal(account.has_password, true); assert.equal(account.password, undefined); assert.equal(account.password_encrypted, undefined);
    const encrypted = (await pool.query("SELECT password_encrypted FROM site_accounts WHERE id=$1", [account.id])).rows[0].password_encrypted;
    assert.notEqual(encrypted, "fixture-password"); assert.equal(decryptAccountPassword(account.id, encrypted), "fixture-password");
    const path = `site-accounts/${account.id}`;
    const credentials = await request(`${path}/credentials`);
    assert.match(credentials.headers.get("cache-control") ?? "", /no-store/);
    assert.deepEqual(await credentials.json(), { username: "doctor", password: "fixture-password" });
    for (const cookie of [cookies[1], cookies[2], ""]) {
      const expected = cookie === cookies[1] ? 404 : cookie === cookies[2] ? 403 : 401;
      assert.equal((await request(`${path}/credentials`, "GET", undefined, cookie)).status, expected);
      assert.equal((await request(path, "PATCH", { username: "stolen", password: "bad" }, cookie)).status, expected);
    }
    for (const endpoint of [path, `sites/${site}/accounts`]) {
      const text = await (await request(endpoint)).text();
      assert.equal(text.includes("password_encrypted"), false); assert.equal(text.includes("fixture-password"), false);
    }
    assert.equal((await request(path, "PATCH", { username: "doctor.updated", password: "new-fixture-password" })).status, 200);
    assert.deepEqual(await (await request(`${path}/credentials`)).json(), { username: "doctor.updated", password: "new-fixture-password" });
    assert.equal((await request(path, "PATCH", { username: "doctor.renamed", password: "" })).status, 200);
    assert.deepEqual(await (await request(`${path}/credentials`)).json(), { username: "doctor.renamed", password: "new-fixture-password" });
    assert.equal((await request(`sites/${site}/accounts`, "POST", { username: "duplicate" })).status, 201);
    assert.equal((await request(path, "PATCH", { username: "duplicate" })).status, 409);
    assert.equal((await request(path, "PATCH", { username: "doctor", password: 123 })).status, 400);
    assert.equal((await request(path, "PATCH", { username: "doctor", password: "x".repeat(1025) })).status, 400);
    assert.equal((await request(`sites/${site}/accounts`, "POST", { username: "bad", password: null })).status, 400);
    const legacy = await request(`sites/${site}/accounts`, "POST", { username: "legacy" });
    const legacyAccount = (await legacy.json()).account; assert.equal(legacyAccount.has_password, false);
    assert.deepEqual(await (await request(`site-accounts/${legacyAccount.id}/credentials`)).json(), { username: "legacy", password: null });
    assert.equal((await request(path, "DELETE")).status, 200);
    assert.equal((await pool.query("SELECT id FROM site_accounts WHERE id=$1", [account.id])).rowCount, 0);
    assert.equal((await request(`${path}/credentials`)).status, 404);
  } finally {
    server?.closeAllConnections();
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    if (appPool) await appPool.end();
    if (created) await database.query(`DROP SCHEMA "${schema}" CASCADE`);
    await database.end();
    for (const [name, value] of Object.entries({ DATABASE_URL: previous.url, PGOPTIONS: previous.options, BROWSER_STATE_KEY: previous.key, JWT_SECRET: previous.jwt })) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});
