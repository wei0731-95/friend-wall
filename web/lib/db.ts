import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { SCHEMA } from './schema.ts';

export type Row = Record<string, any>;
export type Query = <T extends Row = Row>(text: string, params?: unknown[]) => Promise<T[]>;
export type Db = {
  tx<T>(fn: (q: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

/** 有 DATABASE_URL 就連 Supabase；沒有就用本機內嵌的 Postgres，SQL 完全相同。 */
export async function openDb(opts: { url?: string; dir?: string } = {}): Promise<Db> {
  const db = opts.url ? await openPostgres(opts.url) : await openLocal(opts.dir);
  await db.tx(async (q) => {
    await q('select pg_advisory_xact_lock(727001)');
    for (const statement of SCHEMA) await q(statement);
  });
  return db;
}

async function openPostgres(url: string): Promise<Db> {
  const { default: postgres } = await import('postgres');
  // Supabase 給的連線字串沒有 sslmode，這個套件預設就不加密，所以沒寫時一律要求加密。
  const ssl = /[?&]sslmode=/.test(url) ? {} : { ssl: 'require' as const };
  // Supabase 的 transaction pooler 不支援 prepared statements。
  const sql = postgres(url, { prepare: false, max: 3, idle_timeout: 20, connect_timeout: 10, onnotice: () => {}, ...ssl });
  return {
    tx: (fn) =>
      sql.begin((t) =>
        fn(async (text, params = []) => [...(await t.unsafe(text, params as any[]))] as any),
      ) as Promise<any>,
    close: () => sql.end({ timeout: 5 }),
  };
}

async function openLocal(dir?: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  if (dir) mkdirSync(path.dirname(dir), { recursive: true });
  const pg = dir ? await PGlite.create(dir) : await PGlite.create();
  return {
    tx: (fn) =>
      pg.transaction((t) => fn(async (text, params = []) => (await t.query(text, params as any[])).rows as any)) as Promise<any>,
    close: () => pg.close(),
  };
}
