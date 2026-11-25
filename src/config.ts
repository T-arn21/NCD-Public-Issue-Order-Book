export interface Config {
  adminKey: string;
  jwtSecret: string;
  panSecret: string;
  port: number;
  logging: boolean;
}

export function loadConfig(): Config {
  const adminKey = process.env.ADMIN_KEY;
  const jwtSecret = process.env.JWT_SECRET;
  const panSecret = process.env.PAN_SECRET;
  const port = Number(process.env.PORT ?? 3000);
  if (!adminKey || !jwtSecret || jwtSecret.length < 32 || !panSecret || panSecret.length < 32) {
    throw new Error("Set ADMIN_KEY and secrets of at least 32 characters for JWT_SECRET and PAN_SECRET");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be a valid TCP port");
  }
  return { adminKey, jwtSecret, panSecret, port, logging: true };
}
