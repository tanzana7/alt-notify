import { z } from "zod";

const envSchema = z.object({
  APP_NAME: z.string().min(1).max(50).default("Alt Notify"),
  PORT: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().min(1).max(65535).default(3000)),
  DISCORD_TOKEN: z.string().min(1),
  DISCORD_CLIENT_ID: z.string().min(1),
  DISCORD_DEV_GUILD_ID: z.string().optional(),
  OWNER_DISCORD_ID: z.string().optional(),
  ADMIN_STATS_DISCORD_IDS: z.string().optional().default("")
    .transform((value) => [...new Set(value.split(",").map((id) => id.trim()).filter(Boolean))])
    .refine((ids) => ids.every((id) => /^[0-9]{17,20}$/.test(id)), "Discord User IDのみ指定できます"),
  DATABASE_PATH: z.string().default("./data/discord-alt-notify.sqlite"),
  FREE_LINK_LIMIT: z.coerce.number().int().min(1).max(100).default(1),
  MAX_PENDING_PER_MAIN: z.coerce.number().int().min(1).max(10_000).default(200),
  DM_MIN_INTERVAL_MS: z.coerce.number().int().min(0).max(60_000).default(1_000),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  DEVELOPER_TEST_DISCORD_ID: z.string().optional(),
  LINK_CODE_PEPPER: z.string().optional(),
  TURSO_DATABASE_URL: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).optional()),
  TURSO_AUTH_TOKEN: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).optional()),
  HEALTHCHECKS_HEARTBEAT_URL: z.preprocess((value) => value === "" ? undefined : value, z.string().url().refine((value) => value.startsWith("https://"), "HTTPS URLが必要です").optional()),
  HEALTHCHECKS_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(30_000).max(3_600_000).default(60_000),
  HEALTHCHECKS_MAX_PENDING_QUEUE: z.coerce.number().int().min(1).max(100_000).default(200),
  HEALTHCHECKS_MAX_FAILURES_15M: z.coerce.number().int().min(1).max(10_000).default(5),
  HEALTHCHECKS_MAX_INSPECTION_FAILURES_15M: z.coerce.number().int().min(1).max(10_000).default(1),
  HEALTHCHECKS_MAX_QUEUE_AGE_MS: z.coerce.number().int().min(30_000).max(86_400_000).default(300_000),
  HEALTHCHECKS_MAX_OFFSITE_BACKUP_AGE_MS: z.coerce.number().int().min(3_600_000).max(30 * 86_400_000).default(129_600_000),
  HEALTHCHECKS_OFFSITE_STATUS_PATH: z.string().min(1).default("/var/lib/altnoti-monitoring/offsite-backup-status.json"),
  PRIVACY_DELETION_STATE_PATH: z.string().min(1).default("/var/lib/altnoti-monitoring/privacy-deletion-state.json"),
  GUILD_VERIFICATION_PREP_THRESHOLD: z.coerce.number().int().min(1).max(99).default(75),
  GUILD_HARD_LIMIT: z.coerce.number().int().min(2).max(100).default(90)
}).refine((config) => config.GUILD_VERIFICATION_PREP_THRESHOLD < config.GUILD_HARD_LIMIT, {
  message: "GUILD_VERIFICATION_PREP_THRESHOLD must be lower than GUILD_HARD_LIMIT",
  path: ["GUILD_VERIFICATION_PREP_THRESHOLD"]
}).refine((config) => {
  if (!config.TURSO_DATABASE_URL) return true;
  const url = config.TURSO_DATABASE_URL.toLowerCase();
  if (url.startsWith("libsql://") || url.startsWith("https://")) {
    return Boolean(config.TURSO_AUTH_TOKEN);
  }
  return true;
}, {
  message: "TURSO_AUTH_TOKEN is required when TURSO_DATABASE_URL uses libsql:// or https://",
  path: ["TURSO_AUTH_TOKEN"]
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const missing = result.error.issues.map((issue) => issue.path.join(".")).join(", ");
    throw new Error(`必要な環境変数が不足しています: ${missing}`);
  }
  return result.data;
}
