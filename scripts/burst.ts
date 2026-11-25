import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { createTransport, type Transport, type WireResponse } from "./http.js";

interface Line { series: string; units: number }
interface Client { code: string; token: string }
interface Attempt { client: Client; key: string; lines: Line[] }
interface Application {
  application_id: string;
  category: string;
  sequence_no: number;
  lines: Line[];
  total_units: number;
}
interface IssueState {
  id: string;
  status: string;
  categories: { code: string; quota_units: number; accepted_units: number; available_units: number }[];
  series: { code: string; cap_units: number; accepted_units: number; available_units: number }[];
}
type Result = { response: WireResponse; elapsed: number } | { error: string; elapsed: number };

const applyPath = (id: string) => "/issues/" + id + "/applications";
const json = { "content-type": "application/json" };
const minimumUnits = 10;

function readCount(name: string, fallback: number, minimum: number): number {
  const count = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(count) || count < minimum) {
    throw new Error(name + " must be an integer of at least " + minimum);
  }
  return count;
}

function expected<T>(response: WireResponse, status: number, step: string): T {
  if (response.status !== status) throw new Error(step + " returned HTTP " + response.status + ": " + response.text);
  return JSON.parse(response.text) as T;
}

function add(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function checkState(state: IssueState): void {
  let categorySum = 0;
  let seriesSum = 0;
  for (const entry of state.categories) {
    if (entry.available_units < 0 || entry.accepted_units < 0 ||
        entry.available_units + entry.accepted_units !== entry.quota_units) {
      throw new Error("category " + entry.code + " failed to reconcile");
    }
    categorySum += entry.accepted_units;
  }
  for (const entry of state.series) {
    if (entry.available_units < 0 || entry.accepted_units < 0 ||
        entry.available_units + entry.accepted_units !== entry.cap_units) {
      throw new Error("series " + entry.code + " failed to reconcile");
    }
    seriesSum += entry.accepted_units;
  }
  if (categorySum !== seriesSum) throw new Error("category and series totals differ in one snapshot");
}

async function seed(control: Transport, admin: Record<string, string>, count: number): Promise<Client[]> {
  const prefix = randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase();
  const clients: Client[] = [];
  let next = 0;
  const paired = Math.min(80, count - count % 2);
  await Promise.all(Array.from({ length: 32 }, async () => {
    for (let index = next++; index < count; index = next++) {
      const code = "B" + prefix + "-" + index;
      const panIndex = index < paired ? Math.floor(index / 2) : index;
      const pan = "B" + prefix + panIndex.toString(36);
      expected(await control.request("POST", "/clients", admin, { client_code: code, pan, category: "IV" }), 201, "seed client");
      const token = expected<{ token: string }>(
        await control.request("POST", "/auth/token", admin, { client_code: code }), 200, "issue token",
      ).token;
      clients[index] = { code, token };
    }
  }));
  return clients;
}

function workload(clients: Client[], count: number): Attempt[] {
  const attempts: Attempt[] = [];
  const triple: Line[] = ["S1", "S2", "S3"].map((series) => ({ series, units: minimumUnits }));
  const alternate: Line[] = triple.slice(1);
  let unique = 0;
  for (let index = 0; index < count; index++) {
    if (index % 10 === 9) {
      attempts.push(attempts[index - 1]!);
      continue;
    }
    const client = clients[unique % clients.length]!;
    const lines = unique > 80 && unique % 5 === 0 ? alternate : triple;
    attempts.push({ client, key: "burst-" + unique, lines: unique % 2 ? [...lines].reverse() : lines });
    unique++;
  }
  return attempts;
}

function checkAccepted(state: IssueState, accepted: Application[]): void {
  const category = new Map<string, number>();
  const series = new Map<string, number>();
  const ids = new Set<string>();
  const sequences = new Set<number>();
  for (const app of accepted) {
    if (ids.has(app.application_id) || sequences.has(app.sequence_no) ||
        !Number.isSafeInteger(app.sequence_no) || app.sequence_no < 1) {
      throw new Error("application ID or sequence number was reused or invalid");
    }
    ids.add(app.application_id);
    sequences.add(app.sequence_no);
    let sum = 0;
    for (const line of app.lines) {
      series.set(line.series, (series.get(line.series) ?? 0) + line.units);
      sum += line.units;
    }
    if (sum !== app.total_units) throw new Error("accepted application lines do not match its total units");
    category.set(app.category, (category.get(app.category) ?? 0) + sum);
  }
  for (const entry of state.categories) {
    if ((category.get(entry.code) ?? 0) !== entry.accepted_units) {
      throw new Error("accepted applications do not match category " + entry.code);
    }
  }
  for (const entry of state.series) {
    if ((series.get(entry.code) ?? 0) !== entry.accepted_units) {
      throw new Error("accepted application lines do not match series " + entry.code);
    }
  }
}

function checkMetrics(text: string, state: IssueState, accepted: Application[], outcomes: Record<string, number>): void {
  const samples = new Map<string, number>();
  for (const line of text.split("\n")) {
    const parsed = /^(ncd_[a-z_]+)\{issue="([^"]+)"(?:,\w+="([^"]+)")?\} (\d+)$/.exec(line);
    if (parsed && parsed[2] === state.id) samples.set(parsed[1] + "/" + (parsed[3] ?? ""), Number(parsed[4]));
  }
  function check(name: string, label: string, value: number) {
    if ((samples.get(name + "/" + label) ?? 0) !== value) {
      throw new Error("metrics differ for " + name + " " + label);
    }
  }
  for (const entry of state.categories) {
    check("ncd_units_available", entry.code, entry.available_units);
    check("ncd_applications_accepted_total", entry.code,
      accepted.filter((application) => application.category === entry.code).length);
  }
  for (const entry of state.series) check("ncd_series_units_available", entry.code, entry.available_units);
  for (const [reason, count] of Object.entries(outcomes)) {
    if (reason !== "accepted") check("ncd_applications_declined_total", reason, count);
  }
  check("ncd_withdrawals_total", "", 0);
}

function summarize(results: Result[], attempts: Attempt[]) {
  const outcomes: Record<string, number> = Object.create(null) as Record<string, number>;
  const httpDeclines: Record<string, number> = Object.create(null) as Record<string, number>;
  const accepted: Application[] = [];
  const receipts = new Map<string, { body: string; replay: boolean }[]>();
  let serverErrors = 0;
  const errors: string[] = [];
  let smallestCategoryDecline = Infinity;
  for (const [index, result] of results.entries()) {
    if ("error" in result) {
      errors.push(result.error);
      continue;
    }
    const { status, text, replay } = result.response;
    const attempt = attempts[index]!;
    if (status >= 500) {
      serverErrors++;
      continue;
    }
    if (status === 409) {
      const reason = (JSON.parse(text) as { reason: string }).reason;
      add(httpDeclines, reason);
      if (reason === "category_exhausted") {
        smallestCategoryDecline = Math.min(smallestCategoryDecline,
          attempt.lines.reduce((sum, line) => sum + line.units, 0));
      }
      add(outcomes, replay ? "idempotent_replay" : reason);
    } else if (status === 201 && !replay) {
      const app = JSON.parse(text) as Application;
      if (JSON.stringify(app.lines.map(({ series, units }) => ({ series, units }))) !== JSON.stringify(attempt.lines)) {
        errors.push("allocated lines differ from the request");
      }
      accepted.push(app);
      add(outcomes, "accepted");
    } else if (status === 200 && replay) {
      add(outcomes, "idempotent_replay");
    } else {
      errors.push("unexpected HTTP " + status);
    }
    const group = receipts.get(attempt.key) ?? [];
    group.push({ body: text, replay });
    receipts.set(attempt.key, group);
  }
  for (const group of receipts.values()) {
    if (group.filter((response) => !response.replay).length !== 1 ||
        group.some((response) => response.body !== group[0]!.body)) {
      errors.push("a request key did not have exactly one stable original decision");
      break;
    }
  }
  return { accepted, errors, httpDeclines, outcomes, serverErrors, smallestCategoryDecline };
}

async function runBurst(control: Transport, transport: Transport, admin: Record<string, string>,
  issue: IssueState, attempts: Attempt[]) {
  const clientState = { settled: 0, inFlight: 0, peak: 0, snapshots: 0,
    close: undefined as Promise<WireResponse> | undefined };
  const problems: string[] = [];
  let polling: Promise<void> | undefined;
  const readState = async () => {
    const state = expected<IssueState>(await control.request("GET", "/issues/" + issue.id), 200, "read issue");
    checkState(state);
    clientState.snapshots++;
    return state;
  };
  await readState();
  const interval = setInterval(() => {
    polling ??= readState().then(() => undefined)
      .catch((error: unknown) => { problems.push(String(error)); })
      .finally(() => { polling = undefined; });
  }, 100);

  const results = await Promise.all(attempts.map(async ({ client, key, lines }): Promise<Result> => {
    const start = performance.now();
    let sent = false;
    try {
      const response = await transport.request("POST", applyPath(issue.id),
        { ...json, authorization: "Bearer " + client.token, "idempotency-key": key }, { lines }, () => {
          sent = true;
          clientState.inFlight++;
          clientState.peak = Math.max(clientState.peak, clientState.inFlight);
        });
      return { response, elapsed: performance.now() - start };
    } catch (error) {
      return { error: String(error), elapsed: performance.now() - start };
    } finally {
      if (sent) clientState.inFlight--;
      clientState.settled++;
      if (!clientState.close && clientState.settled >= Math.ceil(attempts.length * 0.7)) {
        clientState.close = control.request("POST", "/issues/" + issue.id + "/close",
          { "x-admin-key": admin["x-admin-key"]! }).catch((error: unknown) => {
          problems.push("close transport failed: " + String(error));
          return { status: 0, text: "", replay: false };
        });
      }
    }
  }));
  clearInterval(interval);
  await polling;
  const closed = await clientState.close;
  if (!closed || closed.status !== 200) problems.push("issue close did not return 200");

  const final = await readState();
  const stats = summarize(results, attempts);
  const latencies = results.map((result) => result.elapsed).sort((a, b) => a - b);
  const percentile = (fraction: number) => Math.round(latencies[Math.ceil(latencies.length * fraction) - 1]!);
  console.log(JSON.stringify({
    issue_id: issue.id, attempts: attempts.length, peak_in_flight: clientState.peak, sampled_states: clientState.snapshots,
    decisions: stats.outcomes, http_409_by_reason: stats.httpDeclines, server_errors: stats.serverErrors,
    transport_or_protocol_errors: stats.errors.length, error_examples: stats.errors.slice(0, 4),
    p50_ms: percentile(0.5), p99_ms: percentile(0.99),
    final_status: final.status, categories: final.categories, series: final.series,
  }, null, 2));

  if (stats.serverErrors || stats.errors.length || problems.length) {
    throw new Error(["burst failed", ...problems.slice(0, 4)].join(", "));
  }
  if (clientState.peak < Math.floor(attempts.length * 0.9)) {
    throw new Error("the runner did not achieve 90% of the requested in-flight concurrency");
  }
  if (final.status !== "closed") throw new Error("issue did not close");
  const retail = final.categories.find((entry) => entry.code === "IV");
  if (!retail || retail.available_units >= stats.smallestCategoryDecline) {
    throw new Error("a request declined for category exhaustion would fit in the remaining units");
  }
  checkAccepted(final, stats.accepted);
  const metrics = await control.request("GET", "/metrics");
  if (metrics.status !== 200) throw new Error("metrics returned HTTP " + metrics.status);
  checkMetrics(metrics.text, final, stats.accepted, stats.outcomes);
  const probe = attempts[0]!;
  const afterClose = await control.request("POST", applyPath(issue.id),
    { ...json, authorization: "Bearer " + probe.client.token, "idempotency-key": "post-close" }, { lines: probe.lines });
  if (expected<{ reason: string }>(afterClose, 409, "post-close application").reason !== "issue_closed") {
    throw new Error("a fresh request after close did not receive issue_closed");
  }
  console.log("Reconciliation, replay, metrics, and close checks passed.");
}

async function main() {
  const address = process.argv[2];
  const key = process.env.ADMIN_KEY;
  if (!address || !key) throw new Error("Set ADMIN_KEY, then run: npm run burst -- <BASE_URL>");
  const origin = new URL(address);
  const clientCount = readCount("BURST_CLIENTS", 25_000, 10);
  const count = readCount("BURST_ATTEMPTS", 20_000, 10);
  const admin = { ...json, "x-admin-key": key };
  const control = await createTransport(origin, 32);
  try {
    const ready = await control.request("GET", "/readyz");
    expected(ready, 200, "readiness");
    console.log("Seeding " + clientCount + " synthetic clients and issuing tokens.");
    const clients = await seed(control, admin, clientCount);
    const quota = Math.min(20_000, Math.max(60, Math.floor(count / 3) * minimumUnits));
    const issue = expected<IssueState>(await control.request("POST", "/issues", admin, {
      name: "Burst " + randomUUID(), face_value_paise: 100_000, min_units: minimumUnits,
      categories: [
        { code: "I", quota_units: 5_000 }, { code: "II", quota_units: 5_000 },
        { code: "III", quota_units: 20_000 }, { code: "IV", quota_units: quota, per_pan_limit_paise: 4_000_000 },
      ],
      series: [Math.max(30, Math.floor(quota / 4)), quota, quota].map((cap_units, index) => ({
        code: "S" + (index + 1), tenor_months: 24, coupon_bps: 935, frequency: "monthly", cap_units,
      })),
    }), 201, "create issue");
    const transport = await createTransport(origin, count);
    try {
      await runBurst(control, transport, admin, issue, workload(clients, count));
    } finally {
      await transport.close();
    }
  } finally {
    await control.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
