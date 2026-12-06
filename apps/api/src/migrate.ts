import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Pool } from 'pg';

async function migrate(): Promise<void> {
  const pool = new Pool({
    connectionString:
      process.env.DATABASE_URL ??
      'postgres://webhooks:webhooks-local@localhost:5432/webhooks',
  });
  try {
    const sql = await readFile(
      path.resolve(process.cwd(), 'migrations/001_initial.sql'),
      'utf8',
    );
    await pool.query(sql);
    console.log('Database schema is ready.');
  } finally {
    await pool.end();
  }
}

void migrate().catch((error: unknown) => {
  console.error('Database migration failed:', error);
  process.exitCode = 1;
});
