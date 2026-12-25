import Database from 'better-sqlite3'

export { migrate } from './migrate.js'

/** Opens a SQLite database with foreign keys enforced and WAL enabled for file databases. */
export function openDb(path: string): Database.Database {
  const db = new Database(path)
  db.pragma('foreign_keys = ON')
  // journal_mode = WAL is meaningless (and would fail) for in-memory databases.
  if (!db.memory) db.pragma('journal_mode = WAL')
  return db
}
