import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PoolClient } from 'pg';

export async function inTransaction<T>(client: PoolClient, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    const result = await work();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    // The startup caller discards the connection on failure, including a failed rollback.
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

async function readMigrations(directory: string) {
  const files = (await readdir(directory)).filter(name => name.endsWith('.sql'));
  if (!files.length) throw new Error('No SQL migrations found');
  const versions = new Set<number>();
  const migrations = [];
  for (const name of files) {
    const version = Number(/^(\d+)_.+\.sql$/.exec(name)?.[1]);
    if (!Number.isInteger(version) || version < 1 || version > 2147483647) {
      throw new Error(`Invalid migration version in ${name}`);
    }
    if (versions.has(version)) throw new Error(`Duplicate migration version ${version} in ${name}`);
    versions.add(version);
    const bytes = await readFile(join(directory, name));
    const checksum = createHash('sha256').update(bytes).digest('hex');
    migrations.push({ name, version, checksum, sql: bytes.toString('utf8') });
  }
  return migrations.sort((a, b) => a.version - b.version);
}

// The caller holds the startup lock on this session until demo seeding finishes.
export async function migrate(client: PoolClient, directory: string): Promise<void> {
  const files = await readMigrations(directory);
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version integer PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`);
  const { rows } = await client.query<{ version: number; checksum: string }>(
    'SELECT version, checksum FROM schema_migrations ORDER BY version',
  );
  for (const [index, applied] of rows.entries()) {
    const file = files[index];
    if (file?.version !== applied.version) {
      throw new Error(`Expected applied migration ${applied.version}, found ${file?.name ?? 'no file'}`);
    }
    if (file.checksum !== applied.checksum) throw new Error(`Checksum mismatch for ${file.name}`);
  }

  for (const file of files.slice(rows.length)) {
    try {
      await inTransaction(client, async () => {
        await client.query(file.sql);
        await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [
          file.version, file.checksum,
        ]);
      });
    } catch (cause) {
      const { constraint, code } = cause as { constraint?: string; code?: string };
      const reason = [code, constraint].filter(Boolean).join(' ');
      throw new Error(`Migration ${file.name} failed${reason ? ' (' + reason + ')' : ''}`, { cause });
    }
  }
}
