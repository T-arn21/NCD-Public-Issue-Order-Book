import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { buildApp } from "../src/app.js";
import { createPool } from "../src/db.js";
import { migrate } from "../src/migrate.js";

const adminKey = "concurrency-test";
const database = Boolean(process.env.DATABASE_URL || process.env.PGHOST);
const options = { skip: !database };
type Line = { series: string; units: number };
const ten = [{ series: "S1", units: 10 }];
const syntheticPan = () => randomUUID().replaceAll("-", "").slice(0, 10);

async function fixture(t: TestContext) {
  await migrate();
  const app = await buildApp({
    adminKey, jwtSecret: "jwt-test".repeat(5), panSecret: "pan-test".repeat(5), port: 3000, logging: false,
  });
  t.after(() => app.close());
  const admin = (url: string, payload?: Record<string, unknown>) => app.inject({
    method: "POST", url, headers: { "x-admin-key": adminKey }, payload,
  });
  async function investor(pan = syntheticPan()) {
    const code = randomUUID();
    const created = await admin("/clients", { client_code: code, pan, category: "IV" });
    assert.equal(created.statusCode, 201, created.body);
    const token = await admin("/auth/token", { client_code: code });
    assert.equal(token.statusCode, 200, token.body);
    return { code, authorization: "Bearer " + token.json().token };
  }
  type Investor = Awaited<ReturnType<typeof investor>>;
  async function issue(quota: number, limit = 100_000_000, caps = [quota, quota, quota]) {
    const created = await admin("/issues", {
      name: "Concurrency test", face_value_paise: 100_000, min_units: 10,
      categories: [{ code: "IV", quota_units: quota, per_pan_limit_paise: limit }],
      series: caps.map((cap_units, index) => ({
        code: "S" + (index + 1), tenor_months: 24, coupon_bps: 935, frequency: "monthly", cap_units,
      })),
    });
    assert.equal(created.statusCode, 201, created.body);
    return created.json<{ id: string }>().id;
  }
  function apply(id: string, who: Investor, lines: Line[] = ten, key: string = randomUUID(),
    fields: Record<string, unknown> = {}) {
    return app.inject({
      method: "POST", url: "/issues/" + id + "/applications",
      headers: { authorization: who.authorization, "idempotency-key": key },
      payload: { lines, ...fields },
    });
  }
  function withdraw(id: string, who: Investor) {
    return app.inject({
      method: "POST", url: "/applications/" + id + "/withdraw",
      headers: { authorization: who.authorization },
    });
  }
  async function state(id: string) {
    const response = await app.inject("/issues/" + id);
    assert.equal(response.statusCode, 200, response.body);
    return response.json<{
      status: string;
      categories: { code: string; quota_units: number; available_units: number; accepted_units: number }[];
      series: { code: string; cap_units: number; available_units: number; accepted_units: number }[];
    }>();
  }
  return { app, admin, investor, issue, apply, withdraw, state };
}

test("quota and series caps stay exact for parallel, reversed-order requests", options, async (t) => {
  const api = await fixture(t);
  const clients = await Promise.all(Array.from({ length: 30 }, () => api.investor()));
  const quotaOnly = await api.issue(30, undefined, [100]);
  const quotaResults = await Promise.all(clients.map((who) => api.apply(quotaOnly, who)));
  assert.equal(quotaResults.filter((result) => result.statusCode === 201).length, 3);
  assert.equal(quotaResults.filter((result) => result.json().reason === "category_exhausted").length, 27);
  assert.equal((await api.state(quotaOnly)).categories[0]!.available_units, 0);

  const id = await api.issue(200, undefined, [30, 200, 200]);
  const lines = ["S1", "S2", "S3"].map((series) => ({ series, units: 10 }));
  const requests = Promise.all(clients.map((who, i) => api.apply(id, who, i % 2 ? [...lines].reverse() : lines)));
  for (let i = 0; i < 8; i++) {
    const { categories, series } = await api.state(id);
    assert.equal(categories[0]!.accepted_units + categories[0]!.available_units, 200);
    assert.equal(categories[0]!.accepted_units, series.reduce((sum, entry) => sum + entry.accepted_units, 0));
    series.forEach((entry) => assert.equal(entry.accepted_units + entry.available_units, entry.cap_units));
  }
  const responses = await requests;
  const accepted = responses.filter((response) => response.statusCode === 201);
  assert.equal(accepted.length, 3);
  assert.deepEqual(accepted.map((response) => response.json().sequence_no).sort(), [1, 2, 3]);
  for (const response of responses.filter((response) => response.statusCode !== 201)) {
    assert.equal(response.statusCode, 409, response.body);
    assert.deepEqual(response.json(), { reason: "series_exhausted", series: "S1" });
  }
  const final = await api.state(id);
  assert.equal(final.categories[0]!.accepted_units, 90);
  assert.deepEqual(final.series.map((entry) => entry.accepted_units), [30, 30, 30]);
  const db = createPool(1);
  t.after(() => db.end());
  const persisted = await db.query(`
    SELECT l.series_code, sum(l.units)::integer AS units FROM application_lines l
    JOIN applications a ON a.id = l.application_id WHERE a.issue_id = $1 AND a.status = 'accepted'
    GROUP BY l.series_code ORDER BY l.series_code
  `, [id]);
  assert.deepEqual(persisted.rows.map((entry) => entry.units), [30, 30, 30]);
});

test("concurrent retries, spoofed identities, and cached declines preserve the original decision", options, async (t) => {
  const api = await fixture(t);
  const [owner, other] = await Promise.all([api.investor(), api.investor()]);
  const id = await api.issue(10);
  const replies = await Promise.all(Array.from({ length: 50 }, () => api.apply(
    id, owner!, ten, "retry", { client_code: other!.code, pan: "BADPAN", category: "III" },
  )));
  const accepted = replies.find((response) => response.statusCode === 201);
  assert.ok(accepted);
  assert.equal(replies.filter((response) => response.statusCode === 201).length, 1);
  assert.equal(accepted.json().client_code, owner!.code);
  assert.equal(accepted.json().category, "IV");
  for (const response of replies.filter((response) => response !== accepted)) {
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers["idempotent-replay"], "true");
    assert.deepEqual(response.json(), accepted.json());
  }
  const conflict = await api.apply(id, owner!, [{ series: "S1", units: 20 }], "retry");
  assert.deepEqual(conflict.json(), { reason: "idempotency_conflict" });
  assert.equal(conflict.statusCode, 409);
  const foreign = await api.withdraw(accepted.json().application_id, other!);
  assert.equal(foreign.statusCode, 404);

  const decline = await api.apply(id, other!, ten, "no-stock");
  assert.equal(decline.statusCode, 409);
  assert.equal(decline.json().reason, "category_exhausted");
  const withdrawals = await Promise.all(Array.from({ length: 10 }, () =>
    api.withdraw(accepted.json().application_id, owner!),
  ));
  assert.equal(withdrawals.filter((response) => response.statusCode === 200).length, 1);
  assert.equal(withdrawals.filter((response) => response.json().reason === "already_withdrawn").length, 9);
  const after = await api.state(id);
  assert.equal(after.categories[0]!.available_units, 10);
  assert.equal(after.series[0]!.available_units, 10);
  const replay = await api.apply(id, other!, ten, "no-stock");
  assert.equal(replay.statusCode, 409);
  assert.equal(replay.headers["idempotent-replay"], "true");
  assert.deepEqual(replay.json(), decline.json());
  assert.equal((await api.apply(id, other!)).statusCode, 201);
});

test("shared Retail PAN positions serialize across accounts and open issues", options, async (t) => {
  const api = await fixture(t);
  const pan = syntheticPan();
  const [first, second] = await Promise.all([api.investor(pan), api.investor(pan)]);
  const id = await api.issue(5_000, 100_000_000);
  const hundred = [{ series: "S1", units: 100 }];
  const results = await Promise.all(Array.from({ length: 40 }, (_, i) =>
    api.apply(id, i % 2 ? first! : second!, hundred),
  ));
  assert.equal(results.filter((response) => response.statusCode === 201).length, 10);
  assert.equal(results.filter((response) => response.json().reason === "pan_limit_exceeded").length, 30);

  const lowPan = syntheticPan();
  const [a, b] = await Promise.all([api.investor(lowPan), api.investor(lowPan)]);
  const [low, high] = await Promise.all([api.issue(2_000, 100_000_000), api.issue(2_000, 150_000_000)]);
  const sixLakh = [{ series: "S1", units: 600 }];
  const original = await api.apply(low, a!, sixLakh);
  assert.equal(original.statusCode, 201, original.body);
  const pooled = await api.apply(high, b!, sixLakh);
  assert.deepEqual(pooled.json(), { reason: "pan_limit_exceeded" });
  assert.equal((await api.withdraw(original.json().application_id, a!)).statusCode, 200);
  assert.equal((await api.apply(high, b!, sixLakh)).statusCode, 201);
  assert.deepEqual((await api.apply(low, a!, sixLakh)).json(), { reason: "pan_limit_exceeded" });
  assert.equal((await api.admin("/issues/" + high + "/close")).statusCode, 200);
  assert.equal((await api.apply(low, a!, sixLakh)).statusCode, 201);
});

test("the issue row orders commits and close creates a hard boundary", options, async (t) => {
  const api = await fixture(t);
  const [first, second] = await Promise.all([api.investor(), api.investor()]);
  const id = await api.issue(10_000);
  const pool = createPool(1);
  const db = await pool.connect();
  t.after(async () => { db.release(); await pool.end(); });
  await db.query("BEGIN");
  const firstResult = await db.query("SELECT * FROM ncd_apply($1, $2, $3, $4, $5)", [
    id, first!.code, "held", "test", JSON.stringify(ten),
  ]);
  try {
    assert.equal(firstResult.rows[0].body.sequence_no, 1);
    const secondRequest = api.apply(id, second!);
    assert.equal(await Promise.race([secondRequest.then(() => "finished"), setTimeout(30, "waiting")]), "waiting");
    const close = api.admin("/issues/" + id + "/close");
    await db.query("COMMIT");
    const secondResult = await secondRequest;
    if (secondResult.statusCode === 201) {
      assert.equal(secondResult.json().sequence_no, 2);
    } else {
      assert.equal(secondResult.json().reason, "issue_closed");
    }
    const closed = await close;
    assert.equal(closed.statusCode, 200, closed.body);
  } finally {
    await db.query("ROLLBACK");
  }
  assert.equal((await api.state(id)).status, "closed");
  assert.deepEqual((await api.apply(id, first!)).json(), { reason: "issue_closed" });
  assert.deepEqual((await api.withdraw(firstResult.rows[0].body.application_id, first!)).json(),
    { reason: "issue_closed" });
});

test("invalid lines do not reserve a key", options, async (t) => {
  const api = await fixture(t);
  const who = await api.investor();
  const id = await api.issue(50);
  for (const lines of [
    [{ series: "S9", units: 10 }], [{ series: "S1", units: 1 }], [{ series: "S1", units: -10 }],
    [...ten, ...ten], [{ series: "S1", units: Number.MAX_SAFE_INTEGER }],
  ]) {
    assert.equal((await api.apply(id, who, lines, "validation")).statusCode, 422);
  }
  assert.equal((await api.apply(id, who, ten, "validation")).statusCode, 201);
});
