import dotenv from "dotenv";
import { defineConfig } from "drizzle-kit";

dotenv.config({ quiet: true });

type MigrationDbCredentials =
  | { url: string }
  | {
      host: string;
      port?: number;
      user?: string;
      password?: string;
      database: string;
      ssl: boolean;
    };

function isLocalPlainPostgresHost(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "0.0.0.0" ||
    normalized === "postgres"
  );
}

function toDrizzleDbCredentials(rawUrl: string, envKey: string): MigrationDbCredentials {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Configured ${envKey} is not a valid PostgreSQL connection URL.`);
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(
      `Configured ${envKey} must use the postgres:// or postgresql:// protocol.`
    );
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  const sslMode = parsed.searchParams.get("sslmode")?.toLowerCase();
  const hasOnlyOptionalSslMode =
    parsed.searchParams.size === 0 ||
    (parsed.searchParams.size === 1 && parsed.searchParams.has("sslmode"));

  // Use explicit standard PostgreSQL TCP credentials (ssl: false) for local CI / Docker PostgreSQL
  // so Drizzle Kit's `pg` driver connects directly over TCP port 5432 without TLS or WebSockets.
  if (
    host &&
    database &&
    hasOnlyOptionalSslMode &&
    (sslMode === "disable" || (!sslMode && isLocalPlainPostgresHost(host)))
  ) {
    return {
      host,
      port: parsed.port ? Number(parsed.port) : 5432,
      user: parsed.username ? decodeURIComponent(parsed.username) : undefined,
      password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
      database,
      ssl: false,
    };
  }

  return { url: rawUrl };
}

function getMigrationDbCredentials(): MigrationDbCredentials {
  const target = process.env.DRIZZLE_TARGET;
  const nodeEnv = process.env.NODE_ENV || "development";
  const databaseUrl = process.env.DATABASE_URL?.trim();

  if (target === "test" || nodeEnv === "test") {
    if (nodeEnv === "production") {
      throw new Error(
        "Refusing to run Drizzle CLI against TEST_DATABASE_URL in production."
      );
    }
    const testUrl = process.env.TEST_DATABASE_URL?.trim();
    if (!testUrl) {
      throw new Error(
        "TEST_DATABASE_URL is required when DRIZZLE_TARGET=test."
      );
    }
    if (databaseUrl && testUrl === databaseUrl) {
      throw new Error(
        "Refusing to run Drizzle test migrations when TEST_DATABASE_URL matches DATABASE_URL."
      );
    }
    return toDrizzleDbCredentials(testUrl, "TEST_DATABASE_URL");
  }

  if (!databaseUrl) {
    throw new Error(
      "DATABASE_URL is required in the environment to run Drizzle CLI."
    );
  }
  return toDrizzleDbCredentials(databaseUrl, "DATABASE_URL");
}

export default defineConfig({
  schema: "./config/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: getMigrationDbCredentials(),
});
