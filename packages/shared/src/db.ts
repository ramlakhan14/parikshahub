import { Pool, type PoolClient } from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { mkdirSync } from 'fs';

export interface DbTx {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface DbClient extends DbTx {
  mode: 'pg' | 'pglite';
  serviceName: string;
  drizzle: ReturnType<typeof drizzlePg> | ReturnType<typeof drizzlePglite>;
  transaction<T>(fn: (tx: DbTx) => Promise<T>): Promise<T>;
  migrate(migrations: Array<{ id: string; sql: string }>): Promise<void>;
  close(): Promise<void>;
}

const pgliteInstances = new Map<string, PGlite>();
let pgliteInitChain: Promise<void> = Promise.resolve();

export async function createServiceDb(
  serviceName: string,
  databaseUrl?: string
): Promise<DbClient> {
  const url = databaseUrl || process.env[`DATABASE_URL_${serviceName.toUpperCase().replace(/-/g, '_')}`] || process.env.DATABASE_URL;
  const isPglite =
    !url ||
    url.startsWith('pglite://') ||
    url === 'memory' ||
    process.env.RUNTIME_MODE === 'local';

  if (isPglite) {
    const dataPath = url && url.startsWith('pglite://')
      ? url.slice('pglite://'.length)
      : url === 'memory'
        ? 'memory://'
        : `./data/pglite/${serviceName}`;

    if (dataPath !== 'memory://') {
      mkdirSync(dataPath, { recursive: true });
    }

    const cacheKey = `${serviceName}:${dataPath}`;
    let pgLite = pgliteInstances.get(cacheKey);
    if (!pgLite) {
      const prev = pgliteInitChain;
      let release!: () => void;
      pgliteInitChain = new Promise<void>((r) => {
        release = r;
      });
      await prev;
      try {
        pgLite = dataPath === 'memory://' ? new PGlite() : new PGlite(dataPath);
        await pgLite.waitReady;
        pgliteInstances.set(cacheKey, pgLite);
      } finally {
        release();
      }
    }

    const dbInstance = drizzlePglite(pgLite);
    const client: DbClient = {
      mode: 'pglite',
      serviceName,
      drizzle: dbInstance,
      async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []) {
        const res = await pgLite!.query<T>(sql, params);
        return { rows: res.rows };
      },
      async transaction<T>(fn: (tx: DbTx) => Promise<T>): Promise<T> {
        return pgLite!.transaction(async (tx) => {
          return fn({
            async query<R = Record<string, unknown>>(sql: string, params: unknown[] = []) {
              const res = await tx.query<R>(sql, params);
              return { rows: res.rows };
            },
          });
        });
      },
      async migrate(migrations) {
        await runSqlMigrations(client, migrations);
      },
      async close() {
        if (dataPath === 'memory://') {
          await pgLite!.close();
          pgliteInstances.delete(cacheKey);
        }
      },
    };
    return client;
  }

  const pool = new Pool({ connectionString: url, max: 20 });
  const dbInstance = drizzlePg(pool);
  const client: DbClient = {
    mode: 'pg',
    serviceName,
    drizzle: dbInstance,
    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const res = await pool.query(sql, params);
      return { rows: res.rows as T[] };
    },
    async transaction<T>(fn: (tx: DbTx) => Promise<T>): Promise<T> {
      const pgClient: PoolClient = await pool.connect();
      try {
        await pgClient.query('BEGIN');
        const result = await fn({
          async query<R = Record<string, unknown>>(sql: string, params: unknown[] = []) {
            const res = await pgClient.query(sql, params);
            return { rows: res.rows as R[] };
          },
        });
        await pgClient.query('COMMIT');
        return result;
      } catch (err) {
        await pgClient.query('ROLLBACK');
        throw err;
      } finally {
        pgClient.release();
      }
    },
    async migrate(migrations) {
      await runSqlMigrations(client, migrations);
    },
    async close() {
      await pool.end();
    },
  };
  return client;
}

async function runSqlMigrations(
  db: DbClient,
  migrations: Array<{ id: string; sql: string }>
): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS _schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const appliedRes = await db.query<{ id: string }>('SELECT id FROM _schema_migrations');
  const applied = new Set(appliedRes.rows.map((r) => r.id));

  for (const mig of migrations) {
    if (applied.has(mig.id)) continue;
    await db.transaction(async (tx) => {
      const statements = mig.sql
        .split(/;\s*\n/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      for (const stmt of statements) {
        await tx.query(stmt);
      }
      await tx.query('INSERT INTO _schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [mig.id]);
    });
  }
}
