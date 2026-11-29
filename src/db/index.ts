import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { env } from '../config/env.js';
import * as schema from './schema.js';

export { schema };

export type Database = BetterSQLite3Database<typeof schema>;

export interface DatabaseConnection {
  db: Database;
  sqlite: Database.Database;
  close: () => void;
}

const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));

export const createDatabase = (filename: string = env.DATABASE_URL): DatabaseConnection => {
  const isMemoryDatabase = filename === ':memory:' || filename.startsWith('file:');

  if (!isMemoryDatabase) {
    mkdirSync(dirname(resolve(filename)), { recursive: true, mode: 0o700 });
    closeSync(openSync(filename, 'a', 0o600));
  }

  const sqlite = new Database(filename);

  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('synchronous = NORMAL');
  sqlite.pragma('busy_timeout = 5000');

  const db = drizzle(sqlite, { schema });

  return {
    db,
    sqlite,
    close: () => {
      sqlite.close();
    },
  };
};

export const runMigrations = (db: Database, migrationsFolder: string = MIGRATIONS_FOLDER): void => {
  migrate(db, { migrationsFolder });
};

let connection: DatabaseConnection | null = null;

export const getDatabase = (): DatabaseConnection => {
  connection ??= createDatabase();
  return connection;
};

export const closeDatabase = (): void => {
  connection?.close();
  connection = null;
};
