import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { createTestDatabase } from './support/database';

it('starts the application and seeds a single demo event in the test schema', async () => {
  const db = await createTestDatabase();
  const env = jest.replaceProperty(process, 'env', {
    ...process.env, DATABASE_URL: db.connectionString, SEED_DEMO: 'true',
  });
  try {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const app = module.createNestApplication();
    try {
      await app.init();
      const events = await db.pool.query(`
        SELECT e.name, a.available, (SELECT count(*)::int FROM seats WHERE event_id = e.id) AS seats
        FROM events e LEFT JOIN availability a ON a.event_id = e.id`);
      expect(events.rows).toEqual([{ name: 'Summer Fest', seats: 100, available: 100 }]);
    } finally {
      await app.close();
    }
  } finally {
    env.restore();
    await db.close();
  }
});
