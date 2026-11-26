import { neonConfig, Pool as NeonPool } from "@neondatabase/serverless";
import {
  drizzle as drizzleNeon,
  type NeonDatabase,
} from "drizzle-orm/neon-serverless";
import {
  drizzle as drizzleNodePg,
  type NodePgDatabase,
} from "drizzle-orm/node-postgres";
import { Pool as PgPool } from "pg";
import * as schema from "./schema";

export type AppDatabase = NeonDatabase<Record<string, never>>;

/**
 * Shared query/mutation interface accepted by service helpers that operate either
 * standalone (`db`) or inside a genuine PostgreSQL transaction callback (`tx`).
 */
export type DbClientOrTx = Pick<
  AppDatabase,
  "select" | "insert" | "update" | "delete" | "execute"
>;

export type DatabaseDriverMode = "neon-serverless" | "node-postgres";

type ManagedDatabasePool = NeonPool | PgPool;

export class DatabaseConfigurationError extends Error {
  readonly code = "DATABASE_CONFIGURATION_ERROR";

  constructor(message: string) {
    super(message);
    this.name = "DatabaseConfigurationError";
  }
}

let cachedPool: ManagedDatabasePool | null = null;
let cachedDefaultDb: AppDatabase | null = null;
let cachedConnectionString: string | null = null;
let cachedDriverMode: DatabaseDriverMode | null = null;
let testDbOverride: AppDatabase | null = null;

function ensureWebSocketConstructor(): void {
  if (
    !neonConfig.webSocketConstructor &&
    typeof globalThis.WebSocket === "function"
  ) {
    neonConfig.webSocketConstructor = globalThis.WebSocket;
  }
}

function normalizeHostname(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

function isNeonServerlessHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  return normalized === "neon.tech" || normalized.endsWith(".neon.tech");
}

function isLocalPlainPostgresHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "0.0.0.0" ||
    normalized === "postgres"
  );
}

function parseValidatedDatabaseUrl(
  rawUrl: string | undefined,
  envKey: string
): { connectionString: string; parsed: URL } {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    throw new DatabaseConfigurationError(
      `Required database environment variable ${envKey} is missing.`
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DatabaseConfigurationError(
      `Configured ${envKey} is not a valid PostgreSQL connection URL.`
    );
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new DatabaseConfigurationError(
      `Configured ${envKey} must use the postgres:// or postgresql:// protocol.`
    );
  }

  if (!parsed.hostname) {
    throw new DatabaseConfigurationError(
      `Configured ${envKey} is missing a database host.`
    );
  }

  return { connectionString: trimmed, parsed };
}

function validateDatabaseUrl(rawUrl: string | undefined, envKey: string): string {
  return parseValidatedDatabaseUrl(rawUrl, envKey).connectionString;
}

/**
 * Resolves the database connection string cleanly by runtime environment:
 * - production: requires DATABASE_URL exclusively; rejects test DB usage.
 * - test / DRIZZLE_TARGET=test: requires TEST_DATABASE_URL exclusively and rejects matching DATABASE_URL.
 * - development / other: requires DATABASE_URL explicitly (no hardcoded fallback).
 */
export function resolveDatabaseConnectionString(
  env: NodeJS.ProcessEnv = process.env
): string {
  const nodeEnv = env.NODE_ENV || "development";

  if (nodeEnv === "production") {
    const prodUrl = validateDatabaseUrl(env.DATABASE_URL, "DATABASE_URL");
    const testUrl = env.TEST_DATABASE_URL?.trim();
    if (testUrl && testUrl === prodUrl) {
      throw new DatabaseConfigurationError(
        "Production DATABASE_URL cannot match TEST_DATABASE_URL."
      );
    }
    return prodUrl;
  }

  if (nodeEnv === "test" || env.DRIZZLE_TARGET === "test") {
    const testUrl = validateDatabaseUrl(
      env.TEST_DATABASE_URL,
      "TEST_DATABASE_URL"
    );
    const prodUrl = env.DATABASE_URL?.trim();
    if (prodUrl && testUrl === prodUrl) {
      throw new DatabaseConfigurationError(
        "Test TEST_DATABASE_URL cannot match DATABASE_URL."
      );
    }
    return testUrl;
  }

  return validateDatabaseUrl(env.DATABASE_URL, "DATABASE_URL");
}

/**
 * Selects the PostgreSQL driver cleanly:
 * - production: always uses `@neondatabase/serverless` (`drizzle-orm/neon-serverless`).
 * - local / standard TCP PostgreSQL (e.g. `127.0.0.1:5432` in CI or `localhost:5432`):
 *   uses `pg.Pool` (`drizzle-orm/node-postgres`) over standard PostgreSQL wire protocol.
 * - Neon cloud hosts (`*.neon.tech`): uses `@neondatabase/serverless` unless explicitly overridden in non-production.
 */
export function resolveDatabaseDriver(
  connectionString: string,
  env: NodeJS.ProcessEnv = process.env
): DatabaseDriverMode {
  const { parsed } = parseValidatedDatabaseUrl(
    connectionString,
    "connectionString"
  );
  const nodeEnv = env.NODE_ENV || "development";

  if (nodeEnv === "production") {
    return "neon-serverless";
  }

  const explicitDriver = env.DB_DRIVER?.trim().toLowerCase();
  if (explicitDriver === "pg" || explicitDriver === "node-postgres") {
    return "node-postgres";
  }
  if (explicitDriver === "neon" || explicitDriver === "neon-serverless") {
    return "neon-serverless";
  }

  if (!isNeonServerlessHostname(parsed.hostname)) {
    return "node-postgres";
  }

  return "neon-serverless";
}

function attachPoolErrorHandler(pool: ManagedDatabasePool): void {
  pool.on("error", (err: unknown) => {
    // Never log connection strings or credentials
    console.error("[Database Pool Error]", {
      name: err instanceof Error ? err.name : "PoolError",
      code: (err as { code?: string })?.code ?? "UNKNOWN",
    });
  });
}

function getDefaultDb(): AppDatabase {
  const connectionString = resolveDatabaseConnectionString();
  const driverMode = resolveDatabaseDriver(connectionString);

  if (
    !cachedDefaultDb ||
    cachedConnectionString !== connectionString ||
    cachedDriverMode !== driverMode
  ) {
    if (cachedPool) {
      void cachedPool.end().catch(() => {});
    }

    if (driverMode === "node-postgres") {
      const { parsed } = parseValidatedDatabaseUrl(
        connectionString,
        "TEST_DATABASE_URL"
      );
      const sslMode = parsed.searchParams.get("sslmode")?.toLowerCase();
      const disableSsl =
        sslMode === "disable" ||
        (!sslMode && isLocalPlainPostgresHostname(parsed.hostname));

      const pgPool = new PgPool({
        connectionString,
        ...(disableSsl ? { ssl: false } : {}),
        max: 5,
        idleTimeoutMillis: 20_000,
        connectionTimeoutMillis: 10_000,
      });

      attachPoolErrorHandler(pgPool);
      cachedPool = pgPool;
      cachedDefaultDb = drizzleNodePg({
        client: pgPool,
      }) as unknown as AppDatabase;
    } else {
      ensureWebSocketConstructor();

      const neonPool = new NeonPool({
        connectionString,
        max: process.env.NODE_ENV === "production" ? 10 : 5,
        idleTimeoutMillis: 20_000,
        connectionTimeoutMillis: 10_000,
      });

      attachPoolErrorHandler(neonPool);
      cachedPool = neonPool;
      cachedDefaultDb = drizzleNeon({ client: neonPool });
    }

    cachedConnectionString = connectionString;
    cachedDriverMode = driverMode;
  }

  return cachedDefaultDb;
}

/**
 * Returns the currently initialized driver mode (`"node-postgres"` or `"neon-serverless"`),
 * or `null` if no pool is currently initialized.
 */
export function getActiveDatabaseDriverMode(): DatabaseDriverMode | null {
  return cachedDriverMode;
}

/**
 * Allows isolated automated tests to inject an isolated database adapter.
 * Strictly prohibited in production environments.
 */
export function setDatabaseInstanceForTests(
  override: AppDatabase | NodePgDatabase<Record<string, never>> | null
): void {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Database instance override is prohibited in production.");
  }
  testDbOverride = override as AppDatabase | null;
}

/**
 * Closes any active connection pool cleanly (used by integration test runners).
 */
export async function closeDatabasePool(): Promise<void> {
  if (cachedPool) {
    const poolToClose = cachedPool;
    cachedPool = null;
    cachedDefaultDb = null;
    cachedConnectionString = null;
    cachedDriverMode = null;
    await poolToClose.end();
  }
}

export const db: AppDatabase = new Proxy({} as AppDatabase, {
  get(_target, prop, receiver) {
    if (testDbOverride) {
      if (process.env.NODE_ENV === "production") {
        throw new Error("Database instance override is prohibited in production.");
      }
      const value = Reflect.get(testDbOverride, prop, receiver);
      return typeof value === "function" ? value.bind(testDbOverride) : value;
    }

    const active = getDefaultDb();
    const value = Reflect.get(active, prop, receiver);
    return typeof value === "function" ? value.bind(active) : value;
  },
});

export { schema };
