import { Pool, type PoolClient, type PoolConfig } from "pg";

export function createPool(max: number, settings: PoolConfig = {}): Pool {
  return new Pool({
    ...(process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : {}),
    max,
    connectionTimeoutMillis: 5_000,
    ...settings,
  });
}

export async function transaction<T>(
  pool: Pool,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let connectionError: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      connectionError = rollbackError as Error;
    }
    throw error;
  } finally {
    client.release(connectionError);
  }
}

export const schemaVersion = "002_order_book.sql";

export const issueStateQuery = `
  SELECT jsonb_build_object(
    'id', i.id, 'status', i.status, 'name', i.name,
    'face_value_paise', i.face_value_paise, 'min_units', i.min_units,
    'categories', (
      SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'code', c.code, 'quota_units', c.quota_units, 'accepted_units', c.accepted_units,
        'available_units', c.quota_units - c.accepted_units,
        'per_pan_limit_paise', c.per_pan_limit_paise
      )) ORDER BY c.code), '[]'::jsonb)
      FROM issue_categories c WHERE c.issue_id = i.id
    ),
    'series', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
        'code', s.code, 'tenor_months', s.tenor_months, 'coupon_bps', s.coupon_bps,
        'frequency', s.frequency, 'cap_units', s.cap_units, 'accepted_units', s.accepted_units,
        'available_units', s.cap_units - s.accepted_units
      ) ORDER BY s.code), '[]'::jsonb)
      FROM issue_series s WHERE s.issue_id = i.id
    )
  ) AS body FROM issues i WHERE i.id = $1
`;
