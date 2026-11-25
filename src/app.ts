import { randomUUID } from "node:crypto";
import jwt from "@fastify/jwt";
import Fastify from "fastify";
import type { PoolConfig } from "pg";
import type { Config } from "./config.js";
import { createPool } from "./db.js";
import { registerAdmin } from "./routes/admin.js";
import { registerOperations } from "./routes/operations.js";

export async function buildApp(config: Config, database: PoolConfig = {}) {
  const app = Fastify({
    logger: config.logging,
    logController: new Fastify.LogController({ disableRequestLogging: true }),
    genReqId: () => randomUUID(),
  });
  const adminPool = createPool(8, database);
  const opsPool = createPool(2, {
    ...database, connectionTimeoutMillis: 1_000, query_timeout: 1_000,
  });
  for (const pool of [adminPool, opsPool]) {
    pool.on("error", (error) => app.log.error({ code: (error as NodeJS.ErrnoException).code }, "database connection error"));
  }
  app.addHook("onClose", async () => {
    await Promise.all([adminPool.end(), opsPool.end()]);
  });
  app.addHook("onRequest", async (request, reply) => {
    reply.header("X-Request-Id", request.id);
  });
  app.setErrorHandler((error, request, reply) => {
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      return reply.code(status === 400 ? 422 : status).send({ reason: "invalid_request" });
    }
    const code = (error as NodeJS.ErrnoException).code;
    request.log.error({ code }, "request failed");
    if (code?.startsWith("08") || code === "ECONNREFUSED" || code === "57P01" ||
        (error instanceof Error && /connection terminated|timeout exceeded/i.test(error.message))) {
      return reply.code(503).send({ reason: "database_unavailable" });
    }
    return reply.code(500).send({ reason: "internal_error" });
  });

  await app.register(jwt, {
    secret: config.jwtSecret,
    sign: { algorithm: "HS256", expiresIn: "1h" },
    verify: { algorithms: ["HS256"] },
  });
  registerAdmin(app, adminPool, config);
  registerOperations(app, opsPool);
  return app;
}
