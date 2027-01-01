import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { SqliteDatabase } from "../src/db.js";
import { loadConfig } from "../src/config.js";
import { AccountService } from "../src/services/accounts.js";
import { WatchService } from "../src/services/watches.js";

const tempDirs: string[] = [];

function createTempTursoUrl(): { url: string; filePath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "altnotify-turso-"));
  tempDirs.push(dir);
  const filePath = path.join(dir, "turso.sqlite");
  return { url: pathToFileURL(filePath).href, filePath };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows native libsql file handle release can lag slightly behind close()
    }
  }
});

describe("Turso (@libsql/client) persistence", () => {
  it("persists data to Turso and restores it on a fresh SqliteDatabase.open", async () => {
    const { url } = createTempTursoUrl();
    const localUnusedPath = path.join(os.tmpdir(), `unused-${Date.now()}.sqlite`);

    const db1 = await SqliteDatabase.open(localUnusedPath, { turso: { url } });
    const accounts1 = new AccountService(db1);
    const watches1 = new WatchService(db1, accounts1);

    await accounts1.registerMain("11111111111111111", "MainUser", async () => {});
    const code = accounts1.issueLinkCode("11111111111111111");
    accounts1.approveLinkByHash("22222222222222222", accounts1.hashForApproval(code), "SubUser");
    await watches1.set("99999999999999999", "22222222222222222", false, { isMember: async () => true });

    await db1.flush();
    db1.close();
    expect(fs.existsSync(localUnusedPath)).toBe(false);

    // Simulate Render restart: open a brand new in-memory DB backed by the same Turso URL
    const db2 = await SqliteDatabase.open(localUnusedPath, { turso: { url } });
    const accounts2 = new AccountService(db2);
    const watches2 = new WatchService(db2, accounts2);

    const status = accounts2.getStatus("11111111111111111");
    expect(status.kind).toBe("main");
    if (status.kind === "main") {
      expect(status.links).toHaveLength(1);
      expect(status.links[0]?.username).toBe("SubUser");
    }
    expect(watches2.status("99999999999999999", "22222222222222222")).toBe("off");

    // Verify deletion and verifyUserDeletedOnDisk against Turso
    accounts2.deleteAccount("11111111111111111");
    await db2.verifyUserDeletedOnDisk("11111111111111111");
    db2.close();
  });

  it("loads TURSO_DATABASE_URL and TURSO_AUTH_TOKEN from config", () => {
    const cfg = loadConfig({
      DISCORD_TOKEN: "t",
      DISCORD_CLIENT_ID: "c",
      TURSO_DATABASE_URL: "libsql://example.turso.io",
      TURSO_AUTH_TOKEN: "token-123"
    });
    expect(cfg.TURSO_DATABASE_URL).toBe("libsql://example.turso.io");
    expect(cfg.TURSO_AUTH_TOKEN).toBe("token-123");
  });

  it("rejects remote TURSO_DATABASE_URL without TURSO_AUTH_TOKEN", () => {
    expect(() => loadConfig({
      DISCORD_TOKEN: "t",
      DISCORD_CLIENT_ID: "c",
      TURSO_DATABASE_URL: "libsql://example.turso.io"
    })).toThrow(/TURSO_AUTH_TOKEN/);

    expect(() => loadConfig({
      DISCORD_TOKEN: "t",
      DISCORD_CLIENT_ID: "c",
      TURSO_DATABASE_URL: "https://example.turso.io",
      TURSO_AUTH_TOKEN: ""
    })).toThrow(/TURSO_AUTH_TOKEN/);
  });

  it("syncs sqlite_sequence across restart after deleting all notification_queue rows", async () => {
    const { url } = createTempTursoUrl();
    const { createClient } = await import("@libsql/client");
    const unused = path.join(os.tmpdir(), `unused-seq-${Date.now()}.sqlite`);

    const db1 = await SqliteDatabase.open(unused, { turso: { url } });
    const accounts1 = new AccountService(db1);
    await accounts1.registerMain("11111111111111111", "MainUser", async () => {});
    db1.raw.prepare("INSERT INTO notification_queue(main_user_id, message_id, guild_id, kind, mention_type, target_user_ids, target_labels, available_at, created_at) VALUES (?, ?, ?, 'direct', 'direct', '[]', '[]', 1, 1)")
      .run("11111111111111111", "m1", "g1");
    db1.raw.prepare("INSERT INTO notification_queue(main_user_id, message_id, guild_id, kind, mention_type, target_user_ids, target_labels, available_at, created_at) VALUES (?, ?, ?, 'direct', 'direct', '[]', '[]', 1, 1)")
      .run("11111111111111111", "m2", "g1");
    db1.raw.prepare("DELETE FROM notification_queue").run();
    await db1.flush();
    db1.close();

    // Reopen fresh in-memory DB from Turso where notification_queue is empty but sqlite_sequence is 2
    const db2 = await SqliteDatabase.open(unused, { turso: { url } });
    const inserted = db2.raw.prepare("INSERT INTO notification_queue(main_user_id, message_id, guild_id, kind, mention_type, target_user_ids, target_labels, available_at, created_at) VALUES (?, ?, ?, 'direct', 'direct', '[]', '[]', 1, 1)")
      .run("11111111111111111", "m3", "g1");
    expect(inserted.lastInsertRowid).toBe(3);
    db2.raw.prepare("UPDATE notification_queue SET status='sent', sent_at=2 WHERE id=?").run(inserted.lastInsertRowid);
    await db2.flush();
    db2.close();

    const checkClient = createClient({ url });
    try {
      const rows = await checkClient.execute("SELECT id, status FROM notification_queue");
      expect(rows.rows).toHaveLength(1);
      expect(Number(rows.rows[0]!.id)).toBe(3);
      expect(String(rows.rows[0]!.status)).toBe("sent");
    } finally {
      checkClient.close();
    }
  });

  it("propagates fatal Turso sync failure to flush() and poisons SqliteFacade", async () => {
    let failWrites = false;
    const fakeClient = {
      executeMultiple: async () => ({ rows: [], columns: [], columnTypes: [], rowsAffected: 0, lastInsertRowid: undefined }),
      execute: async (stmt: string | { sql: string }) => {
        const sql = typeof stmt === "string" ? stmt : stmt.sql;
        if (failWrites && sql.toUpperCase().startsWith("INSERT")) {
          throw new Error("simulated turso outage");
        }
        return { rows: [], columns: [], columnTypes: [], rowsAffected: 0, lastInsertRowid: undefined };
      },
      batch: async () => {
        if (failWrites) throw new Error("simulated turso outage");
        return [];
      },
      close: () => {}
    };
    let fatalCalled = false;
    const db = await SqliteDatabase.open("unused.sqlite", {
      tursoClient: fakeClient as unknown as import("@libsql/client").Client,
      onFatalPersistenceError: () => { fatalCalled = true; }
    });
    expect(db.isHealthy()).toBe(true);
    failWrites = true;
    db.raw.prepare("INSERT INTO main_accounts(user_id, username, created_at) VALUES (?, ?, ?)").run("1", "u", 1);
    await expect(db.flush()).rejects.toThrow("simulated turso outage");
    expect(fatalCalled).toBe(true);
    expect(db.isHealthy()).toBe(false);
    expect(db.raw.isPoisoned()).toBe(true);
    db.close();
  }, 15_000);
});
