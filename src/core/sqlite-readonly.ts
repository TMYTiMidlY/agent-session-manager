import { pathToFileURL } from "node:url";

interface ReadOnlyStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
}

export interface ReadOnlyDatabase {
  prepare(sql: string): ReadOnlyStatement;
  exec(sql: string): unknown;
  close(): void;
}

async function databaseFactory(): Promise<((path: string) => ReadOnlyDatabase) | undefined> {
  if (process.versions.bun) {
    const specifier = "bun:sqlite";
    try {
      const { Database } = await import(specifier) as {
        Database?: new (path: string, opts: { readonly: boolean }) => ReadOnlyDatabase;
      };
      if (Database) return path => new Database(path, { readonly: true });
    } catch { /* Runtime without Bun SQLite. */ }
  } else {
    try {
      const { DatabaseSync } = await import("node:sqlite");
      return path => new DatabaseSync(`${pathToFileURL(path).href}?mode=ro`, { readOnly: true }) as ReadOnlyDatabase;
    } catch { /* Older Node releases do not provide node:sqlite. */ }
  }
}

export async function withReadOnlyDatabase<T>(
  path: string,
  query: (db: ReadOnlyDatabase) => T,
  unsupported: () => Error = () => new Error("SQLite requires Node node:sqlite or Bun bun:sqlite with read-only support"),
): Promise<T> {
  const open = await databaseFactory();
  if (!open) throw unsupported();
  const db = open(path);
  try {
    db.exec("PRAGMA query_only = ON");
    db.exec("BEGIN");
    return query(db);
  } finally {
    try { db.exec("ROLLBACK"); } catch { /* Close also releases the read transaction. */ }
    try { db.close(); } catch { /* A failed connection has nothing useful left to close. */ }
  }
}
