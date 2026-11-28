import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import "dotenv/config";
test("Deposit limits enforce Dhaka midnight boundaries, ownership and live ledger updates", { skip: !process.env.DATABASE_URL }, async () => {
  const schema = `deposit_limit_test_${randomUUID().replaceAll("-", "")}`;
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
    const a=randomUUID(),b=randomUUID(),c=randomUUID();
    await pool.query("INSERT INTO site_accounts(id,site_id,username) VALUES($1,$4,'first'),($2,$4,'second'),($3,$4,'no-deposit')",[a,b,c,site]);
    const {expiredDepositsQuery}=await import("../src/routes/deposit-limits.js");
    assert.equal((await request(`deposit-limits/${site}`,"PUT")).status,200);
    assert.equal((await request(`deposit-limits/${site}`,"PUT")).status,200);
    assert.equal((await (await request("deposit-limits")).json()).sites.length,1);
    const deposit=randomUUID();
    await pool.query("INSERT INTO account_ledger(id,account_id,kind,amount,entry_date) VALUES($1,$2,'deposit',100,'2026-11-01'),($3,$4,'deposit',50,'2026-10-31'),($5,$2,'withdrawal',200,'2026-11-07')",[deposit,a,randomUUID(),b,randomUUID()]);
    const expired=async (time:string)=>(await pool.query(expiredDepositsQuery,[owner,time])).rows;
    // Nov 1 is day one: day seven ends at Nov 8 00:00 Dhaka = Nov 7 18:00 UTC.
    let rows=await expired("2026-11-07T17:59:59.999Z");assert.deepEqual(rows.map(r=>r.account_id),[b]);
    rows=await expired("2026-11-07T18:00:00.000Z");assert.equal(rows.length,2);
    assert.equal(rows.find(r=>r.account_id===a).expires_at.toISOString(),"2026-11-07T18:00:00.000Z");
    const newDeposit=randomUUID();
    await pool.query("INSERT INTO account_ledger(id,account_id,kind,amount,entry_date) VALUES($1,$2,'deposit',10,'2026-11-08')",[newDeposit,a]);
    assert.deepEqual((await expired("2026-11-07T18:00:00Z")).map(r=>r.account_id),[b]);
    // Edits and deletes are reflected, with no stale stored expiry flag.
    await pool.query("UPDATE account_ledger SET entry_date='2026-11-01' WHERE id=$1",[newDeposit]);
    assert.equal((await expired("2026-11-07T18:00:00Z")).length,2);
    await pool.query("DELETE FROM account_ledger WHERE account_id=$1 AND kind='deposit'",[a]);
    assert.deepEqual((await expired("2026-11-07T18:00:00Z")).map(r=>r.account_id),[b]);
    for(const cookie of [cookies[1],cookies[2],""]) {
      const expected=cookie===cookies[1]?404:cookie===cookies[2]?403:401;
      assert.equal((await request(`deposit-limits/${site}`,"PUT",undefined,cookie)).status,expected);
      assert.equal((await request(`deposit-limits/${site}`,"DELETE",undefined,cookie)).status,expected);
    }
    assert.deepEqual((await (await request("deposit-limits","GET",undefined,cookies[1])).json()).sites,[]);
    assert.equal((await request("deposit-limits/invalid","PUT")).status,400);
    assert.equal((await request(`deposit-limits/${site}`,"DELETE")).status,200);
    assert.equal((await expired("2026-11-07T18:00:00Z")).length,0);
    assert.equal((await pool.query("SELECT id FROM account_ledger WHERE account_id=$1",[b])).rowCount,1);
    await request(`deposit-limits/${site}`,"PUT");
    await pool.query("DELETE FROM sites WHERE id=$1",[site]);
    assert.equal((await pool.query("SELECT site_id FROM deposit_limit_sites")).rowCount,0);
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
