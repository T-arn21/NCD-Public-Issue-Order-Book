import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { adminGuard } from "../auth.js";
import { issueStateQuery } from "../db.js";
import { type Decision, idParam, sendDecision } from "./applications.js";

export function registerIssues(app: FastifyInstance, pool: Pool, closePool: Pool, adminKey: string): void {
  app.get("/issues/:id", async (request, reply) => {
    const params = idParam.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ reason: "issue_not_found" });
    const result = await pool.query<{ body: Record<string, unknown> }>(issueStateQuery, [params.data.id]);
    if (!result.rowCount) return reply.code(404).send({ reason: "issue_not_found" });
    return result.rows[0]!.body;
  });

  app.post("/issues/:id/close", { onRequest: adminGuard(adminKey) }, async (request, reply) => {
    const params = idParam.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ reason: "issue_not_found" });
    const result = await closePool.query<Decision>("SELECT * FROM ncd_close($1)", [params.data.id]);
    return sendDecision(reply, result.rows[0]!);
  });
}
