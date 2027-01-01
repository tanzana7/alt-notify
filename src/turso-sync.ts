import { createClient, type Client, type InValue } from "@libsql/client";
import type { Database as SqlJsDatabase } from "sql.js";

export interface TursoConfig {
  url: string;
  authToken?: string;
}

export interface TursoStatement {
  sql: string;
  args: InValue[];
}

export const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS main_accounts (user_id TEXT PRIMARY KEY, username TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS account_links (
    sub_user_id TEXT PRIMARY KEY,
    main_user_id TEXT NOT NULL REFERENCES main_accounts(user_id) ON DELETE CASCADE,
    username TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(main_user_id, sub_user_id)
  );
  CREATE TABLE IF NOT EXISTS link_codes (
    code_hash TEXT PRIMARY KEY, main_user_id TEXT NOT NULL REFERENCES main_accounts(user_id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL, used_at INTEGER, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS guild_watches (
    guild_id TEXT NOT NULL, sub_user_id TEXT NOT NULL REFERENCES account_links(sub_user_id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, PRIMARY KEY(guild_id, sub_user_id)
  );
  CREATE TABLE IF NOT EXISTS notification_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT, main_user_id TEXT NOT NULL REFERENCES main_accounts(user_id) ON DELETE CASCADE,
    message_id TEXT NOT NULL, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL CHECK(kind IN ('direct', 'everyone')),
    mention_type TEXT NOT NULL DEFAULT 'direct' CHECK(mention_type IN ('direct', 'role', 'everyone')),
    target_user_ids TEXT NOT NULL, target_labels TEXT NOT NULL, target_role_ids TEXT NOT NULL DEFAULT '[]', target_kinds TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'processing', 'sent', 'failed', 'cancelled')),
    attempts INTEGER NOT NULL DEFAULT 0, available_at INTEGER NOT NULL, last_error TEXT, created_at INTEGER NOT NULL, sent_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS notification_dedup (main_user_id TEXT NOT NULL, message_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(main_user_id, message_id));
  CREATE TABLE IF NOT EXISTS entitlements (user_id TEXT PRIMARY KEY, plan TEXT NOT NULL DEFAULT 'free' CHECK(plan IN ('free', 'pro', 'developer_test')), updated_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_queue_due ON notification_queue(status, available_at);
  CREATE INDEX IF NOT EXISTS idx_watches_guild ON guild_watches(guild_id, enabled);
  CREATE INDEX IF NOT EXISTS idx_link_codes_expiry ON link_codes(expires_at);
`;

export function toLibsqlArgs(params: unknown[]): InValue[] {
  return params.map((value) => (value === undefined ? null : (value as InValue)));
}

const TABLE_LOAD_ORDER: Array<{ name: string; columns: string[] }> = [
  { name: "main_accounts", columns: ["user_id", "username", "created_at"] },
  { name: "account_links", columns: ["sub_user_id", "main_user_id", "username", "created_at"] },
  { name: "link_codes", columns: ["code_hash", "main_user_id", "expires_at", "used_at", "created_at"] },
  { name: "guild_watches", columns: ["guild_id", "sub_user_id", "enabled", "created_at"] },
  {
    name: "notification_queue",
    columns: [
      "id", "main_user_id", "message_id", "guild_id", "channel_id", "kind", "mention_type",
      "target_user_ids", "target_labels", "target_role_ids", "target_kinds",
      "status", "attempts", "available_at", "last_error", "created_at", "sent_at"
    ]
  },
  { name: "notification_dedup", columns: ["main_user_id", "message_id", "created_at"] },
  { name: "entitlements", columns: ["user_id", "plan", "updated_at"] }
];

export class TursoSync {
  private readonly client: Client;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private fatalError: Error | null = null;

  public constructor(config: TursoConfig, private onFatal?: () => void, injectedClient?: Client) {
    this.client = injectedClient ?? createClient({
      url: config.url,
      ...(config.authToken ? { authToken: config.authToken } : {})
    });
  }

  public setFatalHandler(handler: () => void): void {
    this.onFatal = handler;
  }

  public getFatalError(): Error | null {
    return this.fatalError;
  }

  public async migrateRemote(): Promise<void> {
    await this.client.executeMultiple(SCHEMA_SQL);
    const info = await this.client.execute("PRAGMA table_info(notification_queue)");
    const queueColumns = info.rows.map((row) => String(row.name));
    if (!queueColumns.includes("channel_id")) {
      await this.client.execute("ALTER TABLE notification_queue ADD COLUMN channel_id TEXT NOT NULL DEFAULT ''");
    }
    if (!queueColumns.includes("mention_type")) {
      await this.client.execute("ALTER TABLE notification_queue ADD COLUMN mention_type TEXT NOT NULL DEFAULT 'direct' CHECK(mention_type IN ('direct', 'role', 'everyone'))");
      await this.client.execute("UPDATE notification_queue SET mention_type='everyone' WHERE kind='everyone'");
    }
    if (!queueColumns.includes("target_role_ids")) {
      await this.client.execute("ALTER TABLE notification_queue ADD COLUMN target_role_ids TEXT NOT NULL DEFAULT '[]'");
    }
    if (!queueColumns.includes("target_kinds")) {
      await this.client.execute("ALTER TABLE notification_queue ADD COLUMN target_kinds TEXT NOT NULL DEFAULT '[]'");
    }
  }

  public async loadInto(database: SqlJsDatabase): Promise<void> {
    database.run("PRAGMA foreign_keys = OFF");
    database.run("BEGIN");
    try {
      for (const table of TABLE_LOAD_ORDER) {
        const selectSql = `SELECT ${table.columns.join(", ")} FROM ${table.name}`;
        const result = await this.client.execute(selectSql);
        if (result.rows.length === 0) continue;
        const placeholders = table.columns.map(() => "?").join(", ");
        const insertSql = `INSERT INTO ${table.name} (${table.columns.join(", ")}) VALUES (${placeholders})`;
        const statement = database.prepare(insertSql);
        try {
          for (const row of result.rows) {
            const values = table.columns.map((column) => {
              const value = row[column];
              return value === undefined ? null : (value as string | number | Uint8Array | null);
            });
            statement.bind(values);
            statement.step();
            statement.reset();
          }
        } finally {
          statement.free();
        }
      }
      const seqTable = await this.client.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sqlite_sequence' LIMIT 1"
      );
      if (seqTable.rows.length > 0) {
        const seqRows = await this.client.execute("SELECT name, seq FROM sqlite_sequence");
        for (const row of seqRows.rows) {
          const name = String(row.name);
          const seq = Number(row.seq);
          if (!Number.isFinite(seq)) continue;
          const check = database.prepare("SELECT 1 FROM sqlite_sequence WHERE name = ?");
          let exists = false;
          try {
            check.bind([name]);
            exists = check.step();
          } finally {
            check.free();
          }
          const write = database.prepare(
            exists
              ? "UPDATE sqlite_sequence SET seq = ? WHERE name = ?"
              : "INSERT INTO sqlite_sequence (seq, name) VALUES (?, ?)"
          );
          try {
            write.bind([seq, name]);
            write.step();
          } finally {
            write.free();
          }
        }
      }
      database.run("COMMIT");
    } catch (error) {
      try { database.run("ROLLBACK"); } catch { /* ignore rollback error */ }
      throw error;
    } finally {
      database.run("PRAGMA foreign_keys = ON");
    }
  }

  public enqueue(statements: TursoStatement[]): void {
    if (this.fatalError) {
      throw this.fatalError;
    }
    if (this.closed || statements.length === 0) return;
    const batch = statements.map((statement) => ({ sql: statement.sql, args: statement.args }));
    this.queue = this.queue.then(async () => {
      if (this.fatalError) throw this.fatalError;
      await this.sendWithRetry(batch);
    }).catch((error: unknown) => {
      const normalized = error instanceof Error ? error : new Error(String(error));
      this.fatalError = normalized;
      this.closed = true;
      console.error(JSON.stringify({
        time: new Date().toISOString(),
        level: "error",
        message: "turso sync failed",
        error: normalized.message
      }));
      this.onFatal?.();
    });
  }

  private async withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
        })
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async sendWithRetry(batch: TursoStatement[]): Promise<void> {
    const retryDelaysMs = [500, 1500, 3000];
    const maxAttempts = retryDelaysMs.length + 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        if (batch.length === 1) {
          await this.withTimeout(this.client.execute(batch[0]!), 10_000, "turso execute");
        } else {
          await this.withTimeout(this.client.batch(batch, "write"), 10_000, "turso batch");
        }
        return;
      } catch (error) {
        if (attempt === maxAttempts) throw error;
        await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt - 1]!));
      }
    }
  }

  public async flush(timeoutMs?: number): Promise<void> {
    if (timeoutMs !== undefined) {
      await this.withTimeout(this.queue, timeoutMs, "turso flush");
    } else {
      await this.queue;
    }
    if (this.fatalError) throw this.fatalError;
  }

  public async verifyUserDeleted(userId: string): Promise<void> {
    await this.flush();
    if (!userId) throw new Error("invalid deletion identity");
    const checks: Array<[string, string]> = [
      ["main_accounts", "user_id"], ["account_links", "sub_user_id"], ["account_links", "main_user_id"],
      ["guild_watches", "sub_user_id"], ["link_codes", "main_user_id"], ["notification_queue", "main_user_id"],
      ["notification_dedup", "main_user_id"], ["entitlements", "user_id"]
    ];
    for (const [table, column] of checks) {
      const result = await this.client.execute({ sql: `SELECT 1 FROM ${table} WHERE ${column}=? LIMIT 1`, args: [userId] });
      if (result.rows.length > 0) throw new Error("database deletion verification failed");
    }
    const queueRows = await this.client.execute("SELECT target_user_ids, target_labels, target_kinds FROM notification_queue");
    for (const row of queueRows.rows) {
      const ids: unknown = JSON.parse(String(row.target_user_ids));
      const labels: unknown = JSON.parse(String(row.target_labels));
      const kinds: unknown = JSON.parse(String(row.target_kinds));
      if (
        !Array.isArray(ids) || !Array.isArray(labels) || !Array.isArray(kinds) ||
        ids.length !== labels.length || (kinds.length !== 0 && kinds.length !== ids.length) ||
        ids.some((id) => typeof id !== "string") || ids.includes(userId)
      ) {
        throw new Error("database deletion verification failed");
      }
    }
  }

  public close(): void {
    this.closed = true;
    this.client.close();
  }
}
