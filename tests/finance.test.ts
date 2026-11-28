import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import "dotenv/config";
test("Monthly ledger validates exact amounts, owner access, aggregates and permanent scoped deletion", { skip: !process.env.DATABASE_URL }, async () => {
  const schema = `ledger_test_${randomUUID().replaceAll("-", "")}`;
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
    const secondSite = randomUUID();
    await pool.query("INSERT INTO sites(id,owner_id,name,url) VALUES($1,$2,'Second','https://example.org/')", [secondSite,owner]);
    const a = randomUUID(), b = randomUUID(), c = randomUUID();
    await pool.query("INSERT INTO site_accounts(id,site_id,username) VALUES($1,$4,'first'),($2,$4,'second'),($3,$5,'third')", [a,b,c,site,secondSite]);
    const path = (account: string) => `finance/accounts/${account}/entries`;
    const body = (kind: string, amount: string, entry_date = "2026-11-12") => ({kind,amount,entry_date,note:"Fixture"});
    const add = async (account: string, kind: string, amount: string, date?: string) => { const r=await request(path(account),"POST",body(kind,amount,date));assert.equal(r.status,201);return (await r.json()).id; };
    const deposit = await add(a,"deposit","100.10");
    await add(a,"deposit","0.20");
    const withdrawal = await add(a,"withdrawal","150.40");
    await add(b,"deposit","200"); await add(b,"withdrawal","100");
    await add(c,"deposit","99"); await add(a,"deposit","70","2026-12-01");
    const summary = async (scope: string,id: string,month="2026-11") => (await request(`finance/${scope}/${id}?month=${month}`)).json();
    assert.deepEqual((await summary("accounts",a)).totals,{deposit:"100.30",withdrawal:"150.40",income:"50.10"});
    assert.deepEqual((await summary("sites",site)).totals,{deposit:"300.30",withdrawal:"250.40",income:"-49.90"});
    assert.equal((await summary("sites",site)).accounts.length,2);
    for(const cookie of [cookies[1],cookies[2],""]) {
      const status=cookie===cookies[1]?404:cookie===cookies[2]?403:401;
      for(const scope of ["accounts","sites"]) assert.equal((await request(`finance/${scope}/${scope==="accounts"?a:site}?month=2026-11`,"GET",undefined,cookie)).status,status);
      assert.equal((await request(path(a),"POST",body("deposit","9"),cookie)).status,status);
      assert.equal((await request(`finance/sites/${site}?month=2026-11`,"DELETE",undefined,cookie)).status,status);
    }
    for(const invalid of [body("deposit","0"),body("deposit","-1"),body("deposit","1.001"),body("other","1"),body("deposit","1","2026-02-30"),body("deposit","1","2026-13-01")]) assert.equal((await request(path(a),"POST",invalid)).status,400);
    assert.equal((await request(`finance/sites/${site}?month=2026-13`)).status,400);
    assert.equal((await request(`${path(b)}/${deposit}`,"PATCH",body("deposit","1"))).status,404);
    assert.equal((await request(`${path(a)}/${deposit}`,"PATCH",body("deposit","50.10"))).status,200);
    assert.equal((await request(`${path(a)}/${withdrawal}`,"DELETE")).status,200);
    assert.equal((await summary("accounts",a)).totals.deposit,"50.30");
    assert.equal((await request(`finance/accounts/${a}?month=2026-11`,"DELETE")).status,200);
    assert.equal((await summary("accounts",a)).count,0);
    assert.equal((await summary("accounts",a,"2026-12")).totals.deposit,"70.00");
    assert.equal((await summary("accounts",b)).count,2);
    assert.equal((await request(`finance/sites/${site}?month=2026-11`,"DELETE")).status,200);
    assert.equal((await summary("sites",site)).count,0);
    assert.equal((await summary("sites",secondSite)).count,1);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM account_ledger")).rows[0].count,2);
    await pool.query("DELETE FROM sites WHERE id=$1",[site]);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM account_ledger WHERE account_id=$1",[a])).rows[0].count,0);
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
