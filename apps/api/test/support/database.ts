import { randomBytes } from 'node:crypto';
import { Client, Pool } from 'pg';

export async function createTestDatabase() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('Set DATABASE_URL to a PostgreSQL test database');

  const schema = `test_${randomBytes(16).toString('hex')}`;
  const url = new URL(databaseUrl);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const connectionString = url.toString();
  const pool = new Pool({ connectionString });
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
  } catch (error) {
    await pool.end();
    throw error;
  }

  async function close(): Promise<void> {
    await pool.end();
    const client = new Client({ connectionString: databaseUrl });
    try {
      await client.connect();
      await client.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await client.end();
    }
  }

  return { schema, pool, connectionString, close };
}
