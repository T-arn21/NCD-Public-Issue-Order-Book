import { Histogram, Registry } from "@prometheus-io/client";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";

const metricTypes = {
  ncd_applications_accepted_total: ["counter", "Applications accepted since issue creation"],
  ncd_applications_declined_total: ["counter", "Application declines and idempotent replays by outcome"],
  ncd_units_available: ["gauge", "Available units by issue category"],
  ncd_series_units_available: ["gauge", "Available units by issue series"],
  ncd_withdrawals_total: ["counter", "Applications withdrawn since issue creation"],
} as const;

interface Sample {
  metric: keyof typeof metricTypes;
  issue: string;
  label: string | null;
  value: string;
}

const snapshot = `
  WITH application_counts AS (
    SELECT issue_id, category, count(*) AS accepted,
      count(*) FILTER (WHERE status = 'withdrawn') AS withdrawn
    FROM applications GROUP BY issue_id, category
  )
  SELECT 'ncd_applications_accepted_total' AS metric, c.issue_id AS issue, c.code AS label,
    coalesce(a.accepted, 0)::text AS value
  FROM issue_categories c
  LEFT JOIN application_counts a ON a.issue_id = c.issue_id AND a.category = c.code
  UNION ALL
  SELECT 'ncd_applications_declined_total', issue_id, reason, total::text FROM issue_declines
  UNION ALL
  SELECT 'ncd_units_available', issue_id, code, (quota_units - accepted_units)::text FROM issue_categories
  UNION ALL
  SELECT 'ncd_series_units_available', issue_id, code, (cap_units - accepted_units)::text FROM issue_series
  UNION ALL
  SELECT 'ncd_withdrawals_total', i.id, NULL, coalesce(sum(a.withdrawn), 0)::text
  FROM issues i LEFT JOIN application_counts a ON a.issue_id = i.id
  GROUP BY i.id
  ORDER BY metric, issue, label
`;

function quote(value: string): string {
  return '"' + value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"') + '"';
}

const labelNames: Partial<Record<keyof typeof metricTypes, string>> = {
  ncd_applications_accepted_total: "category",
  ncd_applications_declined_total: "reason",
  ncd_units_available: "category",
  ncd_series_units_available: "series",
};

export function registerObservability(app: FastifyInstance, pool: Pool): void {
  const registry = new Registry();
  const httpLatency = new Histogram({
    name: "ncd_http_request_duration_seconds",
    help: "Elapsed time to serve each HTTP request",
    labelNames: ["route", "status"] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
    registers: [registry],
  });

  app.addHook("onResponse", async (request, reply) => {
    const route = request.routeOptions.url ?? "unmatched";
    httpLatency.observe({ route, status: String(reply.statusCode) }, reply.elapsedTime / 1_000);
    if (route !== "/issues/:id/applications") return;
    request.log.info({
      request_id: request.id,
      issue_id: request.applicationIssue,
      client_code: request.investorCode,
      status: reply.statusCode,
      outcome: request.applicationOutcome ?? "request_error",
    }, "application decided");
  });

  app.get("/metrics", async (_request, reply) => {
    const result = await pool.query<Sample>(snapshot);
    const lines: string[] = [];
    const samples = new Map<Sample["metric"], Sample[]>();
    for (const sample of result.rows) {
      const group = samples.get(sample.metric) ?? [];
      group.push(sample);
      samples.set(sample.metric, group);
    }
    for (const name of Object.keys(metricTypes) as Sample["metric"][]) {
      const [type, help] = metricTypes[name];
      lines.push("# HELP " + name + " " + help, "# TYPE " + name + " " + type);
      for (const sample of samples.get(name) ?? []) {
        const extra = sample.label === null ? "" : "," + labelNames[name] + "=" + quote(sample.label);
        lines.push(name + "{issue=" + quote(sample.issue) + extra + "} " + sample.value);
      }
    }
    return reply.type(registry.contentType).send(lines.join("\n") + "\n" + await registry.metrics());
  });
}
