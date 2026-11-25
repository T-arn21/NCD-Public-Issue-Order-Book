import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import type { Config } from "../src/config.js";
import { migrate } from "../src/migrate.js";

const config: Config = {
  adminKey: "test-admin",
  jwtSecret: "test-jwt-key".repeat(4),
  panSecret: "test-pan-key".repeat(4),
  port: 3000,
  logging: false,
};

test("liveness does not need the database and responses carry a request ID", async (t) => {
  const app = await buildApp(config);
  t.after(() => app.close());
  const response = await app.inject("/healthz");
  assert.equal(response.statusCode, 200);
  assert.match(String(response.headers["x-request-id"]), /^[a-f0-9-]{36}$/);
});

test("an admin can seed a client, issue a token and create an issue", {
  skip: !process.env.DATABASE_URL && !process.env.PGHOST,
}, async (t) => {
  await migrate();
  const app = await buildApp(config);
  t.after(() => app.close());
  const headers = { "x-admin-key": config.adminKey };
  const admin = (url: string, payload: Record<string, unknown>) =>
    app.inject({ method: "POST", url, headers, payload });
  const clientCode = randomUUID();
  const client = { client_code: clientCode, pan: "ABCDE1234F", category: "IV" };
  const unauthorized = await app.inject({ method: "POST", url: "/clients", payload: client });
  assert.equal(unauthorized.statusCode, 401);
  const created = await admin("/clients", client);
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().pan_masked, "ABCXXXX34F");
  assert.equal((await admin("/clients", client)).statusCode, 200);
  assert.equal((await admin("/clients", { ...client, category: "III" })).statusCode, 409);
  const token = await admin("/auth/token", { client_code: clientCode });
  assert.equal(token.statusCode, 200, token.body);
  assert.equal(app.jwt.verify<{ sub: string }>(token.json().token).sub, clientCode);
  const issue = await admin("/issues", {
    name: "Test issue", face_value_paise: 100_000, min_units: 10,
    categories: [{ code: "IV", quota_units: 50, per_pan_limit_paise: 100_000_000 }],
    series: [{ code: "S1", tenor_months: 24, coupon_bps: 935, frequency: "monthly", cap_units: 100 }],
  });
  assert.equal(issue.statusCode, 201, issue.body);
  assert.equal(issue.json().status, "open");
  assert.equal(issue.json().categories[0].available_units, 50);
  assert.equal(issue.json().series[0].accepted_units, 0);
  assert.equal((await app.inject("/readyz")).statusCode, 200);
});
