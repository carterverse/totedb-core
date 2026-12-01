import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import {
  V1_SCHEMA_SQL,
  V2_SCHEMA_SQL,
  V3_SCHEMA_SQL,
} from "./schema.js";

export const LATEST_SCHEMA_VERSION = 3;

export interface MigrationRecord {
  version: number;
  name: string;
  checksum: string;
  appliedAt: string;
}

interface Migration {
  version: number;
  name: string;
  source: string;
  up(db: Database.Database): void;
}

function hasColumn(
  db: Database.Database,
  table: string,
  column: string,
): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  return rows.some((row) => row.name === column);
}

function addColumn(
  db: Database.Database,
  table: string,
  column: string,
  definition: string,
): void {
  if (!hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function applyV2(db: Database.Database): void {
  addColumn(db, "schema_migrations", "name", "TEXT NOT NULL DEFAULT 'legacy'");
  addColumn(db, "schema_migrations", "checksum", "TEXT NOT NULL DEFAULT ''");

  addColumn(db, "threads", "canonical_provider_node_id", "TEXT");
  addColumn(
    db,
    "threads",
    "canonical_path_source",
    "TEXT NOT NULL DEFAULT 'none'",
  );
  addColumn(db, "threads", "last_import_run_id", "TEXT");

  addColumn(db, "messages", "provider_node_id", "TEXT");
  addColumn(db, "messages", "parent_provider_node_id", "TEXT");
  addColumn(db, "messages", "provider_message_id", "TEXT");
  addColumn(db, "messages", "branch_id", "TEXT");
  addColumn(
    db,
    "messages",
    "path_role",
    "TEXT NOT NULL DEFAULT 'unknown'",
  );
  addColumn(
    db,
    "messages",
    "lifecycle_state",
    "TEXT NOT NULL DEFAULT 'unknown'",
  );
  addColumn(db, "messages", "content_fingerprint", "TEXT");
  addColumn(db, "messages", "source_import_run_id", "TEXT");
  addColumn(db, "messages", "source_locator", "TEXT");

  addColumn(db, "chunks", "content_part_id", "TEXT");
  addColumn(db, "chunks", "source_import_run_id", "TEXT");
  addColumn(db, "chunks", "source", "TEXT");
  addColumn(db, "chunks", "branch_id", "TEXT");
  addColumn(db, "chunks", "path_role", "TEXT");
  addColumn(db, "chunks", "source_locator", "TEXT");

  addColumn(db, "ingest_runs", "input_fingerprint", "TEXT");
  addColumn(
    db,
    "ingest_runs",
    "parser_version",
    "TEXT NOT NULL DEFAULT 'unknown'",
  );
  addColumn(
    db,
    "ingest_runs",
    "dry_run",
    "INTEGER NOT NULL DEFAULT 0",
  );
  addColumn(
    db,
    "ingest_runs",
    "warnings_json",
    "TEXT NOT NULL DEFAULT '[]'",
  );

  db.exec(V2_SCHEMA_SQL);
}

function applyV3(db: Database.Database): void {
  addColumn(db, "provider_nodes", "raw_json", "TEXT");
  addColumn(db, "content_parts", "raw_json", "TEXT");
  addColumn(
    db,
    "ingest_runs",
    "redaction_count",
    "INTEGER NOT NULL DEFAULT 0",
  );
  addColumn(
    db,
    "ingest_runs",
    "raw_payload_preservation",
    "TEXT NOT NULL DEFAULT 'none'",
  );
  addColumn(
    db,
    "artifacts",
    "availability_state",
    "TEXT NOT NULL DEFAULT 'reference_only'",
  );
  db.exec(V3_SCHEMA_SQL);
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "initial-context-caddy-schema",
    source: V1_SCHEMA_SQL,
    up: (db) => db.exec(V1_SCHEMA_SQL),
  },
  {
    version: 2,
    name: "provider-identity-and-provenance",
    source: [
      "add schema_migrations name/checksum",
      "add thread canonical node/path/run",
      "add message provider/branch/fingerprint/run/locator",
      "add chunk content-part/run/provider/branch/path/locator",
      "add ingest fingerprint/parser/dry-run/warnings",
      V2_SCHEMA_SQL,
    ].join("\n"),
    up: applyV2,
  },
  {
    version: 3,
    name: "typed-content-redaction-and-raw-scope",
    source: [
      "add provider_nodes raw_json",
      "add content_parts raw_json",
      "add ingest redaction count/raw preservation",
      "add artifact availability state",
      V3_SCHEMA_SQL,
    ].join("\n"),
    up: applyV3,
  },
];

function checksum(migration: Migration): string {
  return createHash("sha256")
    .update(`${migration.version}:${migration.name}:${migration.source}`)
    .digest("hex");
}

function ensureMigrationTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT 'legacy',
      checksum TEXT NOT NULL DEFAULT ''
    )
  `);
  addColumn(db, "schema_migrations", "name", "TEXT NOT NULL DEFAULT 'legacy'");
  addColumn(db, "schema_migrations", "checksum", "TEXT NOT NULL DEFAULT ''");
}

export function migrateDatabase(db: Database.Database): MigrationRecord[] {
  db.pragma("foreign_keys = ON");
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("busy_timeout = 5000");
  ensureMigrationTable(db);

  for (const migration of MIGRATIONS) {
    const existing = db
      .prepare(
        "SELECT version, name, checksum, applied_at FROM schema_migrations WHERE version = ?",
      )
      .get(migration.version) as
      | {
          version: number;
          name: string;
          checksum: string;
          applied_at: string;
        }
      | undefined;
    if (existing) {
      const expected = checksum(migration);
      if (existing.checksum && existing.checksum !== expected) {
        throw new Error(
          `Migration ${migration.version} checksum mismatch; refusing to continue.`,
        );
      }
      continue;
    }

    const run = db.transaction(() => {
      migration.up(db);
      db.prepare(
        `INSERT INTO schema_migrations (version, name, checksum, applied_at)
         VALUES (?, ?, ?, ?)`,
      ).run(
        migration.version,
        migration.name,
        checksum(migration),
        new Date().toISOString(),
      );
    });
    run();
  }
  return getMigrationStatus(db);
}

export function getMigrationStatus(
  db: Database.Database,
): MigrationRecord[] {
  const table = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
    )
    .get();
  if (!table) return [];
  if (!hasColumn(db, "schema_migrations", "name")) {
    const legacyRows = db
      .prepare(
        "SELECT version, applied_at FROM schema_migrations ORDER BY version",
      )
      .all() as Array<{ version: number; applied_at: string }>;
    return legacyRows.map((row) => ({
      version: row.version,
      name: "legacy",
      checksum: "",
      appliedAt: row.applied_at,
    }));
  }
  const rows = db
    .prepare(
      "SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version",
    )
    .all() as Array<{
    version: number;
    name: string;
    checksum: string;
    applied_at: string;
  }>;
  return rows.map((row) => ({
    version: row.version,
    name: row.name,
    checksum: row.checksum,
    appliedAt: row.applied_at,
  }));
}
