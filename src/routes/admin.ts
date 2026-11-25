import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { adminGuard, panIdentity } from "../auth.js";
import type { Config } from "../config.js";
import { issueStateQuery, transaction } from "../db.js";

const clientCode = z.string().trim().min(1).max(128);
const categoryCode = z.enum(["I", "II", "III", "IV"]);
const seriesCode = z.string().trim().min(1).max(128);
const createClient = z.object({
  client_code: clientCode,
  pan: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{1,32}$/),
  category: categoryCode,
});
const issue = z.object({
  name: z.string().trim().min(1).max(256),
  face_value_paise: z.int().positive(),
  min_units: z.int().positive(),
  series: z.array(z.object({
    code: seriesCode,
    tenor_months: z.int32().positive(),
    coupon_bps: z.int32().nonnegative(),
    frequency: z.string().trim().min(1).max(128),
    cap_units: z.int().nonnegative(),
  })).min(1),
  categories: z.array(z.object({
    code: categoryCode,
    quota_units: z.int().nonnegative(),
    per_pan_limit_paise: z.int().nonnegative().optional(),
  })).min(1),
}).refine((value) =>
  new Set(value.series.map((series) => series.code)).size === value.series.length &&
  new Set(value.categories.map((category) => category.code)).size === value.categories.length,
);

export function registerAdmin(app: FastifyInstance, pool: Pool, config: Config): void {
  const preHandler = adminGuard(config.adminKey);
  app.post("/clients", { preHandler }, async (request, reply) => {
    const parsed = createClient.safeParse(request.body);
    if (!parsed.success) return reply.code(422).send({ reason: "invalid_client" });
    const { client_code, pan, category } = parsed.data;
    const { key, masked } = panIdentity(pan, config.panSecret);
    const outcome = await transaction(pool, async (db) => {
      await db.query("INSERT INTO pan_identities VALUES ($1, $2) ON CONFLICT DO NOTHING", [key, masked]);
      const created = await db.query(
        "INSERT INTO clients VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [client_code, key, category],
      );
      if (created.rowCount) return 201;
      const existing = (await db.query<{ pan_key: string; category: string }>(
        "SELECT pan_key, category FROM clients WHERE client_code = $1", [client_code],
      )).rows[0];
      return existing?.pan_key === key && existing.category === category ? 200 : 409;
    });
    if (outcome === 409) return reply.code(409).send({ reason: "client_conflict" });
    return reply.code(outcome).send({ client_code, pan_masked: masked, category });
  });

  app.post("/auth/token", { preHandler }, async (request, reply) => {
    const parsed = z.object({ client_code: clientCode }).safeParse(request.body);
    if (!parsed.success) return reply.code(422).send({ reason: "invalid_client" });
    const { client_code } = parsed.data;
    const client = await pool.query("SELECT 1 FROM clients WHERE client_code = $1", [client_code]);
    if (!client.rowCount) return reply.code(404).send({ reason: "client_not_found" });
    return { token: app.jwt.sign({ sub: client_code }) };
  });

  app.post("/issues", { preHandler }, async (request, reply) => {
    const parsed = issue.safeParse(request.body);
    if (!parsed.success) return reply.code(422).send({ reason: "invalid_issue" });
    const spec = parsed.data;
    const state = await transaction(pool, async (db) => {
      const created = await db.query<{ id: string }>(
        "INSERT INTO issues (name, face_value_paise, min_units) VALUES ($1, $2, $3) RETURNING id",
        [spec.name, spec.face_value_paise, spec.min_units],
      );
      const { id } = created.rows[0]!;
      await db.query(`
        INSERT INTO issue_categories (issue_id, code, quota_units, per_pan_limit_paise)
        SELECT $1, code, quota_units, per_pan_limit_paise
        FROM jsonb_to_recordset($2::jsonb) AS c(code text, quota_units bigint, per_pan_limit_paise bigint)
      `, [id, JSON.stringify(spec.categories)]);
      await db.query(`
        INSERT INTO issue_series (issue_id, code, tenor_months, coupon_bps, frequency, cap_units)
        SELECT $1, code, tenor_months, coupon_bps, frequency, cap_units
        FROM jsonb_to_recordset($2::jsonb) AS s(
          code text, tenor_months integer, coupon_bps integer, frequency text, cap_units bigint
        )
      `, [id, JSON.stringify(spec.series)]);
      return (await db.query(issueStateQuery, [id])).rows[0].body;
    });
    return reply.code(201).send(state);
  });
}
