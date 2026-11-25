import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";

export const idParam = z.object({ id: z.uuid() });
const keySpec = z.string().min(1).max(256).regex(/^[\x21-\x7e]+$/);
const requestSpec = z.object({
  lines: z.array(z.object({
    series: z.string().trim().min(1).max(128),
    units: z.int().positive(),
  })).min(1),
}).refine((value) => new Set(value.lines.map((line) => line.series)).size === value.lines.length);

export interface Decision {
  http_status: number;
  body: Record<string, unknown>;
  replay: boolean;
}
declare module "fastify" {
  interface FastifyRequest {
    investorCode: string | null;
    applicationIssue: string | null;
    applicationOutcome: string | null;
  }
}

export function sendDecision(reply: FastifyReply, decision: Decision) {
  if (decision.replay) reply.header("Idempotent-Replay", "true");
  return reply.code(decision.http_status).send(decision.body);
}

async function investorGuard(request: FastifyRequest, reply: FastifyReply) {
  try {
    const token = await request.jwtVerify<{ sub?: string }>();
    if (!token.sub) {
      request.applicationOutcome = "unauthorized";
      return reply.code(401).send({ reason: "unauthorized" });
    }
    request.investorCode = token.sub;
  } catch {
    request.applicationOutcome = "unauthorized";
    return reply.code(401).send({ reason: "unauthorized" });
  }
}

export function registerApplications(app: FastifyInstance, write: Pool, control: Pool): void {
  app.decorateRequest("investorCode", null);
  app.decorateRequest("applicationIssue", null);
  app.decorateRequest("applicationOutcome", null);
  app.post("/issues/:id/applications", { onRequest: investorGuard }, async (request, reply) => {
    const params = idParam.safeParse(request.params);
    if (!params.success) {
      request.applicationOutcome = "issue_not_found";
      return reply.code(404).send({ reason: request.applicationOutcome });
    }
    const issue = params.data.id.toLowerCase();
    request.applicationIssue = issue;
    const key = keySpec.safeParse(request.headers["idempotency-key"]);
    const body = requestSpec.safeParse(request.body);
    if (!key.success || !body.success) {
      request.applicationOutcome = key.success ? "invalid_lines" : "invalid_idempotency_key";
      return reply.code(422).send({ reason: request.applicationOutcome });
    }
    const lines = JSON.stringify(body.data.lines);
    const digest = createHash("sha256").update(issue).update("\n").update(lines).digest("hex");
    const result = await write.query<Decision>("SELECT * FROM ncd_apply($1, $2, $3, $4, $5)", [
      issue, request.investorCode, key.data, digest, lines,
    ]);
    const decision = result.rows[0]!;
    request.applicationOutcome = decision.replay ? "idempotent_replay" : String(decision.body.reason ?? "accepted");
    return sendDecision(reply, decision);
  });

  app.post("/applications/:id/withdraw", { onRequest: investorGuard }, async (request, reply) => {
    const params = idParam.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ reason: "application_not_found" });
    const result = await control.query<Decision>("SELECT * FROM ncd_withdraw($1, $2)", [
      params.data.id, request.investorCode,
    ]);
    return sendDecision(reply, result.rows[0]!);
  });
}
