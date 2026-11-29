import { closeDatabase, getDatabase, runMigrations } from './index.js';

const { db } = getDatabase();

try {
  runMigrations(db);
  console.log('Database migrations applied successfully.');
} finally {
  closeDatabase();
}
