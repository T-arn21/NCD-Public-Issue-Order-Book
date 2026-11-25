import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createPool, transaction } from "./db.js";

export async function migrate(directory = "db/migrations"): Promise<void> {
  const files = (await readdir(directory)).filter((file) => /^\d+_.+\.sql$/.test(file)).sort();
  const pool = createPool(1);
  try {
    await transaction(pool, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(615492017, 1)");
      await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (filename text PRIMARY KEY)");
      for (const file of files) {
        const existing = await client.query("SELECT 1 FROM schema_migrations WHERE filename = $1", [file]);
        if (existing.rowCount) continue;
        await client.query(await readFile(join(directory, file), "utf8"));
        await client.query("INSERT INTO schema_migrations VALUES ($1)", [file]);
      }
    });
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await migrate();
  process.stdout.write("Database migrations applied\n");
}
