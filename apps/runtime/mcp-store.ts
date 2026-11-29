import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const tokenHash = (value: string) => createHash("sha256").update(value).digest("hex");
export const newSecret = () => randomBytes(32).toString("base64url");

/** Installation-local OAuth state. Only hashes of bearer credentials are persisted. */
export function createMcpStore(path: string, now = () => Date.now()) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS mcp_records (
      kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, expires_at INTEGER NOT NULL,
      PRIMARY KEY(kind,id)
    );
    CREATE TABLE IF NOT EXISTS mcp_settings (app_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
  `);
  return {
    now,
    get<T>(kind: string, id: string): T | undefined {
      const row = db.prepare("SELECT value FROM mcp_records WHERE kind=? AND id=? AND expires_at>?").get(kind, id, now()) as { value: string } | undefined;
      return row ? JSON.parse(row.value) as T : undefined;
    },
    put(kind: string, id: string, value: unknown, expiresAt: number) {
      db.prepare("DELETE FROM mcp_records WHERE expires_at<=?").run(now());
      const count = db.prepare("SELECT count(*) AS n FROM mcp_records WHERE kind=?").get(kind) as { n: number };
      if (count.n >= 10000) throw new Error("MCP state capacity reached. Remove unused connections and retry.");
      db.prepare("INSERT OR REPLACE INTO mcp_records VALUES(?,?,?,?)").run(kind, id, JSON.stringify(value), expiresAt);
    },
    remove(kind: string, id: string) { db.prepare("DELETE FROM mcp_records WHERE kind=? AND id=?").run(kind, id); },
    list<T>(kind: string): Array<T & { recordId: string }> {
      const rows = db.prepare("SELECT id,value FROM mcp_records WHERE kind=? AND expires_at>?").all(kind, now()) as { id: string; value: string }[];
      return rows.map(row => ({ ...JSON.parse(row.value), recordId: row.id }));
    },
    enabled(appId: string) {
      return Boolean((db.prepare("SELECT enabled FROM mcp_settings WHERE app_id=?").get(appId) as { enabled: number } | undefined)?.enabled);
    },
    setEnabled(appId: string, enabled: boolean) {
      db.prepare("INSERT OR REPLACE INTO mcp_settings VALUES(?,?)").run(appId, Number(enabled));
    },
    transaction<T>(run: () => T): T {
      db.exec("BEGIN IMMEDIATE");
      try { const value = run(); db.exec("COMMIT"); return value; }
      catch (error) { db.exec("ROLLBACK"); throw error; }
    },
    close() { db.close(); },
  };
}
export type McpStore = ReturnType<typeof createMcpStore>;
