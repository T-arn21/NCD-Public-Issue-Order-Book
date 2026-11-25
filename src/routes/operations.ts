import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { schemaVersion } from "../db.js";

export function registerOperations(app: FastifyInstance, pool: Pool): void {
  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_request, reply) => {
    try {
      const result = await pool.query("SELECT 1 FROM schema_migrations WHERE filename = $1", [schemaVersion]);
      if (result.rowCount) return { status: "ready" };
    } catch {
      return reply.code(503).send({ status: "unavailable" });
    }
    return reply.code(503).send({ status: "unavailable" });
  });
}
