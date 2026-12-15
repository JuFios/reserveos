import { createTestDatabase } from './support/database';

it('isolates identically named tables across schemas on every connection', async () => {
  const a = await createTestDatabase();
  try {
    const b = await createTestDatabase();
    try {
      expect(a.schema).not.toBe(b.schema);
      for (const db of [a, b]) {
        expect((await db.pool.query('SHOW search_path')).rows[0].search_path).toBe(db.schema);
        await db.pool.query('CREATE TABLE probe (id integer)');
      }
      const writer = await a.pool.connect();
      try {
        await writer.query('INSERT INTO probe VALUES (1)');
        expect((await a.pool.query('SELECT * FROM probe')).rows).toEqual([{ id: 1 }]);
        expect((await b.pool.query('SELECT count(*)::int AS n FROM probe')).rows[0].n).toBe(0);
      } finally {
        writer.release();
      }
    } finally {
      await b.close();
    }
    expect((await a.pool.query('SELECT to_regnamespace($1) AS schema', [b.schema])).rows[0].schema).toBeNull();
    expect((await a.pool.query('SELECT * FROM probe')).rows).toEqual([{ id: 1 }]);
  } finally {
    await a.close();
  }
});

it('requires an explicit database URL', async () => {
  const env = jest.replaceProperty(process, 'env', { ...process.env, DATABASE_URL: '' });
  try {
    await expect(createTestDatabase()).rejects.toThrow(/DATABASE_URL/);
  } finally {
    env.restore();
  }
});
