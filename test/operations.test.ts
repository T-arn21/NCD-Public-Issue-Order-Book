import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/migrate.js";

const config = {
  adminKey: "operations-test", jwtSecret: "test-jwt".repeat(5),
  panSecret: "test-pan".repeat(5), port: 3000, logging: false,
};

test("readiness reports database failure while liveness remains up", async (t) => {
  const app = await buildApp(config, { host: "127.0.0.1", port: 1, connectionString: undefined });
  t.after(() => app.close());
  assert.equal((await app.inject("/readyz")).statusCode, 503);
  assert.equal((await app.inject("/healthz")).statusCode, 200);
});

test("metrics count lifecycle decisions and survive an API restart", {
  skip: !process.env.DATABASE_URL && !process.env.PGHOST,
}, async () => {
  await migrate();
  let app = await buildApp(config);
  try {
    const suffix = randomUUID().replaceAll("-", "").slice(0, 10);
    const headers = { "x-admin-key": config.adminKey };
    const actor = "metrics-" + suffix;
    const seeded = await app.inject({
      method: "POST", url: "/clients", headers,
      payload: { client_code: actor, pan: suffix, category: "IV" },
    });
    assert.equal(seeded.statusCode, 201, seeded.body);
    const created = await app.inject({
      method: "POST", url: "/issues", headers, payload: {
        name: "Metrics test", face_value_paise: 100_000, min_units: 10,
        series: [{ code: "S1", tenor_months: 24, coupon_bps: 900, frequency: "annual", cap_units: 10 }],
        categories: [{ code: "IV", quota_units: 10, per_pan_limit_paise: 100_000_000 }],
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    const issue = created.json().id;
    const authorization = "Bearer " + app.jwt.sign({ sub: actor });
    const apply = (key: string) => app.inject({
      method: "POST", url: "/issues/" + issue + "/applications",
      headers: { authorization, "idempotency-key": key }, payload: { lines: [{ series: "S1", units: 10 }] },
    });
    const accepted = await apply("a");
    assert.equal(accepted.statusCode, 201, accepted.body);
    assert.equal((await apply("a")).statusCode, 200);
    assert.equal((await apply("b")).statusCode, 409);
    assert.equal((await apply("b")).statusCode, 409);
    const withdrawn = await app.inject({
      method: "POST", url: "/applications/" + accepted.json().application_id + "/withdraw",
      headers: { authorization },
    });
    assert.equal(withdrawn.statusCode, 200, withdrawn.body);

    const snapshot = await app.inject("/metrics");
    assert.equal(snapshot.statusCode, 200, snapshot.body);
    assert.match(String(snapshot.headers["content-type"]), /^text\/plain/);
    assert.match(snapshot.body, /ncd_http_request_duration_seconds_count\{route="\/issues\/:id\/applications",status="201"\} 1/);
    await app.close();
    app = await buildApp(config);
    const persisted = (await app.inject("/metrics")).body;
    const samples = [
      'ncd_applications_accepted_total{issue="' + issue + '",category="IV"} 1',
      'ncd_applications_declined_total{issue="' + issue + '",reason="category_exhausted"} 1',
      'ncd_applications_declined_total{issue="' + issue + '",reason="idempotent_replay"} 2',
      'ncd_units_available{issue="' + issue + '",category="IV"} 10',
      'ncd_series_units_available{issue="' + issue + '",series="S1"} 10',
      'ncd_withdrawals_total{issue="' + issue + '"} 1',
    ];
    for (const sample of samples) assert.ok(persisted.split("\n").includes(sample), sample);
  } finally {
    await app.close();
  }
});
