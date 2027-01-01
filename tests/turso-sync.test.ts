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
});
