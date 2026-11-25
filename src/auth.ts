import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";

export function adminGuard(key: string) {
  const expected = createHash("sha256").update(key).digest();
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const actual = request.headers["x-admin-key"];
    if (typeof actual !== "string" ||
        !timingSafeEqual(expected, createHash("sha256").update(actual).digest())) {
      return reply.code(401).send({ reason: "unauthorized" });
    }
  };
}

export function panIdentity(pan: string, secret: string) {
  return {
    key: createHmac("sha256", secret).update(pan).digest("hex"),
    masked: pan.length >= 8
      ? pan.slice(0, 3) + "X".repeat(pan.length - 6) + pan.slice(-3)
      : "X".repeat(pan.length),
  };
}
