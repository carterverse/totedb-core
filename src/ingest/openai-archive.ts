import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { ImportWarning } from "../types.js";

export interface OpenAiArchiveFile {
  path: string;
  name: string;
  shardIndex?: number;
}

export interface OpenAiArchiveDiscovery {
  inputPath: string;
  directory: boolean;
  files: OpenAiArchiveFile[];
  warnings: ImportWarning[];
}

export function discoverOpenAiArchive(
  inputPath: string,
): OpenAiArchiveDiscovery {
  const stat = statSync(inputPath);
  if (!stat.isDirectory()) {
    return {
      inputPath,
      directory: false,
      files: [{ path: inputPath, name: basename(inputPath) }],
      warnings: [],
    };
  }

  const entries = readdirSync(inputPath, { withFileTypes: true });
  const shards = entries
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const match = /^conversations-(\d+)\.json$/i.exec(entry.name);
      return match
        ? {
            path: join(inputPath, entry.name),
            name: entry.name,
            shardIndex: Number.parseInt(match[1] ?? "", 10),
          }
        : null;
    })
    .filter((entry): entry is OpenAiArchiveFile & { shardIndex: number } =>
      Boolean(entry),
    )
    .sort(
      (left, right) =>
        left.shardIndex - right.shardIndex || left.name.localeCompare(right.name),
    );
  const unsplit = entries.find(
    (entry) => entry.isFile() && entry.name.toLowerCase() === "conversations.json",
  );
  const warnings: ImportWarning[] = [];

  if (shards.length === 0) {
    if (!unsplit) {
      throw new Error(
        `OpenAI archive directory contains neither conversations.json nor conversations-NNN.json shards: ${inputPath}`,
      );
    }
    return {
      inputPath,
      directory: true,
      files: [
        {
          path: join(inputPath, unsplit.name),
          name: unsplit.name,
        },
      ],
      warnings,
    };
  }

  if (unsplit) {
    warnings.push({
      code: "openai.archive_unsplit_ignored",
      severity: "info",
      message:
        "The archive contains conversations.json and numbered shards; ToteDB used the numbered shards to avoid duplicate ingestion.",
      sourceLocator: inputPath,
    });
  }

  const seen = new Set<number>();
  const duplicates = new Set<number>();
  for (const shard of shards) {
    if (seen.has(shard.shardIndex)) duplicates.add(shard.shardIndex);
    seen.add(shard.shardIndex);
  }
  if (duplicates.size > 0) {
    throw new Error(
      `OpenAI archive contains duplicate shard indexes: ${[...duplicates]
        .sort((a, b) => a - b)
        .map((index) => String(index).padStart(3, "0"))
        .join(", ")}`,
    );
  }

  const maximum = shards.at(-1)?.shardIndex ?? -1;
  const missing: number[] = [];
  for (let index = 0; index <= maximum; index += 1) {
    if (!seen.has(index)) missing.push(index);
  }
  if (missing.length > 0) {
    warnings.push({
      code: "openai.archive_missing_shards",
      severity: "warning",
      message: `OpenAI archive is missing shard sequence(s): ${missing
        .map((index) => String(index).padStart(3, "0"))
        .join(", ")}.`,
      sourceLocator: inputPath,
    });
  }

  return { inputPath, directory: true, files: shards, warnings };
}

export function fingerprintOpenAiArchive(
  files: Array<{ name: string; fingerprint: string }>,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        files.map((file) => ({
          name: file.name,
          fingerprint: file.fingerprint,
        })),
      ),
    )
    .digest("hex");
}
