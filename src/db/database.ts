import { Global, Inject, Injectable, Module, OnModuleDestroy } from '@nestjs/common';
import { createPool, Pool, PoolConnection } from 'mysql2/promise';

export const MYSQL_POOL = Symbol('MYSQL_POOL');

@Injectable()
export class Db implements OnModuleDestroy {
  constructor(@Inject(MYSQL_POOL) readonly pool: Pool) {}

  /**
   * Execute fn dans une transaction READ COMMITTED.
   * Commit si fn reussit, rollback sinon, connexion toujours rendue au pool.
   */
  async transaction<T>(fn: (conn: PoolConnection) => Promise<T>): Promise<T> {
    const conn = await this.pool.getConnection();
    try {
      await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await conn.beginTransaction();
      const result = await fn(conn);
      await conn.commit();
      return result;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  async onModuleDestroy() {
    await this.pool.end();
  }
}

export const isDuplicateKey = (err: unknown, key?: string): boolean => {
  const e = err as { code?: string; sqlMessage?: string };
  return e?.code === 'ER_DUP_ENTRY' && (!key || (e.sqlMessage ?? '').includes(key));
};

@Global()
@Module({
  providers: [
    {
      provide: MYSQL_POOL,
      useFactory: () =>
        createPool({
          // DB_SOCKET (ex. /var/run/mysqld/mysqld.sock) pour un MySQL local sans TLS
          ...(process.env.DB_SOCKET
            ? { socketPath: process.env.DB_SOCKET }
            : { host: process.env.DB_HOST ?? '127.0.0.1', port: Number(process.env.DB_PORT ?? 3306) }),
          user: process.env.DB_USER ?? 'root',
          password: process.env.DB_PASSWORD ?? '',
          database: process.env.DB_NAME ?? 'eci_drive',
          // MySQL 8 + Docker en local : le 1er login caching_sha2 sans TLS a besoin
          // de la cle publique du serveur. A laisser a false en prod (utiliser TLS).
          allowPublicKeyRetrieval: process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL === 'true',
          connectionLimit: 20,
          timezone: 'Z',
          dateStrings: false,
        }),
    },
    Db,
  ],
  exports: [Db],
})
export class DatabaseModule {}
