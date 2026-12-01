import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface AppConfig {
  dbPath: string;
  host: string;
  port: number;
  bearerToken?: string;
  allowedOrigins: string[];
}

function parsePort(value: string | undefined): number {
  if (!value) return 8787;
  const port = Number.parseInt(value, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid TOTEDB_PORT: ${value}`);
  }
  return port;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const legacyDb = process.env.CONTEXT_CADDY_DB;
  const dbPath = resolve(
    overrides.dbPath ??
      process.env.TOTEDB_DB ??
      legacyDb ??
      join(homedir(), ".totedb", "totedb.sqlite"),
  );
  const host = overrides.host ?? process.env.TOTEDB_HOST ?? "127.0.0.1";
  const port = overrides.port ?? parsePort(process.env.TOTEDB_PORT);
  const bearerToken = overrides.bearerToken ?? process.env.TOTEDB_TOKEN;
  const allowedOrigins =
    overrides.allowedOrigins ??
    (process.env.TOTEDB_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean);

  if (!isLoopback(host) && !bearerToken) {
    throw new Error(
      "TOTEDB_TOKEN is required when the HTTP server binds beyond localhost.",
    );
  }

  return {
    dbPath,
    host,
    port,
    allowedOrigins,
    ...(bearerToken ? { bearerToken } : {}),
  };
}

export function isLoopback(host: string): boolean {
  return ["127.0.0.1", "::1", "localhost"].includes(host.toLowerCase());
}
