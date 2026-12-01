import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  discoverOpenAiArchive,
  fingerprintOpenAiArchive,
} from "../src/ingest/openai-archive.js";

describe("OpenAI split archive discovery", () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  function directory(): string {
    const value = mkdtempSync(join(tmpdir(), "totedb-openai-archive-"));
    directories.push(value);
    return value;
  }

  it("orders a contiguous numbered archive", () => {
    const path = directory();
    writeFileSync(join(path, "conversations-001.json"), "[]");
    writeFileSync(join(path, "conversations-000.json"), "[]");

    const archive = discoverOpenAiArchive(path);

    expect(archive.files.map((file) => file.name)).toEqual([
      "conversations-000.json",
      "conversations-001.json",
    ]);
    expect(archive.warnings).toEqual([]);
  });

  it("reports a missing sequence number explicitly", () => {
    const path = directory();
    writeFileSync(join(path, "conversations-000.json"), "[]");
    writeFileSync(join(path, "conversations-002.json"), "[]");

    const archive = discoverOpenAiArchive(path);

    expect(archive.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "openai.archive_missing_shards",
          severity: "warning",
          message: expect.stringContaining("001"),
        }),
      ]),
    );
  });

  it("uses conversations.json when no shards exist", () => {
    const path = directory();
    writeFileSync(join(path, "conversations.json"), "[]");

    const archive = discoverOpenAiArchive(path);

    expect(archive.files.map((file) => file.name)).toEqual([
      "conversations.json",
    ]);
  });

  it("binds aggregate identity to shard names and fingerprints", () => {
    expect(
      fingerprintOpenAiArchive([
        { name: "conversations-000.json", fingerprint: "a" },
        { name: "conversations-001.json", fingerprint: "b" },
      ]),
    ).not.toBe(
      fingerprintOpenAiArchive([
        { name: "conversations-000.json", fingerprint: "b" },
        { name: "conversations-001.json", fingerprint: "a" },
      ]),
    );
  });
});
