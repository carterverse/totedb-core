import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { getMigrationStatus, LATEST_SCHEMA_VERSION } from "../src/db/migrations.js";
import { V1_SCHEMA_SQL } from "../src/db/schema.js";
import { MemoryStore } from "../src/db/store.js";

describe("database migrations", () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("upgrades a populated v1 database without losing project data", () => {
    const directory = mkdtempSync(join(tmpdir(), "totedb-migration-"));
    directories.push(directory);
    const path = join(directory, "legacy.sqlite");
    const legacy = new Database(path);
    legacy.exec(V1_SCHEMA_SQL);
    legacy
      .prepare("INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)")
      .run("workspace-1", "Legacy", "2026-01-01T00:00:00.000Z");
    legacy
      .prepare(
        `INSERT INTO projects
          (id, workspace_id, name, slug, summary, instructions, tags_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, '', '', '[]', ?, ?)`,
      )
      .run(
        "project-1",
        "workspace-1",
        "Preserved",
        "preserved",
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00.000Z",
      );
    legacy.close();

    const store = new MemoryStore(path);
    expect(store.getProject("project-1").name).toBe("Preserved");
    const migrations = getMigrationStatus(store.db);
    expect(migrations.at(-1)?.version).toBe(LATEST_SCHEMA_VERSION);
    expect(
      store.db
        .prepare("PRAGMA table_info(messages)")
        .all()
        .some((column) => (column as { name: string }).name === "path_role"),
    ).toBe(true);
    store.close();
  });
});
