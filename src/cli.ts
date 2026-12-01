#!/usr/bin/env node
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { loadConfig } from "./config.js";
import {
  getMigrationStatus,
  LATEST_SCHEMA_VERSION,
  migrateDatabase,
} from "./db/migrations.js";
import { MemoryStore } from "./db/store.js";
import {
  CLAUDE_PARSER_VERSION,
  parseClaudeExport,
} from "./ingest/claude.js";
import { parseClaudeProjectAssignment } from "./ingest/claude-assignment.js";
import {
  OPENAI_PARSER_VERSION,
  parseOpenAiExport,
} from "./ingest/openai.js";
import {
  discoverOpenAiArchive,
  fingerprintOpenAiArchive,
} from "./ingest/openai-archive.js";
import { formatBrief, formatSearchResults } from "./mcp/format.js";
import { serveHttp } from "./mcp/http.js";
import { serveStdio } from "./mcp/stdio.js";
import type { ImportReport, ImportWarning, MemoryKind } from "./types.js";

const HELP = `ToteDB — Carry your AI work forward.

Portable, verifiable continuity for AI projects.

Usage:
  totedb project create --workspace <name> --name <name> [options]
  totedb project list [--query <text>]
  totedb import openai <conversations.json|archive-directory> --project <id-or-slug> [--dry-run]
  totedb import claude <conversations.json> --project <id-or-slug> [--dry-run]
  totedb import report <run-id> --format <json|table|markdown> [--output <path>]
  totedb validate <path> --provider <openai|claude>
  totedb assignment validate <claude-assignment.json>
  totedb search <query> [--project <id-or-slug>] [--include-alternates]
  totedb brief --project <id-or-slug>
  totedb memory save --project <id-or-slug> --kind <kind> --title <title> --content <text>
  totedb db status
  totedb db migrate
  totedb db migrate-legacy --from <legacy.sqlite>
  totedb serve --transport <stdio|http> [--host <host>] [--port <port>]

Global option:
  --db <path>  SQLite database path (default: ~/.totedb/totedb.sqlite)

Search options:
  --provider <openai|claude|generic>
  --role <role>
  --include-alternates

Memory kinds:
  decision, insight, constraint, todo, status, handoff

Compatibility:
  CONTEXT_CADDY_DB is accepted for one transition release when TOTEDB_DB is unset.
`;

class CliArgs {
  readonly command: string;
  readonly positionals: string[] = [];
  private readonly flags = new Map<string, string | boolean>();

  constructor(argv: string[]) {
    this.command = argv[0] ?? "help";
    for (let index = 1; index < argv.length; index += 1) {
      const token = argv[index];
      if (!token) continue;
      if (token.startsWith("--")) {
        const [rawName, inlineValue] = token.slice(2).split("=", 2);
        if (!rawName) continue;
        if (inlineValue !== undefined) {
          this.flags.set(rawName, inlineValue);
          continue;
        }
        const next = argv[index + 1];
        if (next && !next.startsWith("--")) {
          this.flags.set(rawName, next);
          index += 1;
        } else {
          this.flags.set(rawName, true);
        }
      } else {
        this.positionals.push(token);
      }
    }
  }

  optional(name: string): string | undefined {
    const value = this.flags.get(name);
    return typeof value === "string" ? value : undefined;
  }

  boolean(name: string): boolean {
    return this.flags.get(name) === true;
  }

  required(name: string): string {
    const value = this.optional(name);
    if (!value) throw new Error(`Missing required option --${name}.`);
    return value;
  }

  number(name: string, fallback: number): number {
    const value = this.optional(name);
    if (!value) return fallback;
    const parsed = Number.parseInt(value, 10);
    if (!Number.isInteger(parsed)) {
      throw new Error(`Option --${name} must be an integer.`);
    }
    return parsed;
  }
}

function readJsonWithFingerprint(path: string): {
  input: unknown;
  fingerprint: string;
} {
  try {
    const configuredLimit = Number.parseInt(
      process.env.TOTEDB_MAX_EXPORT_BYTES ?? "1073741824",
      10,
    );
    if (!Number.isInteger(configuredLimit) || configuredLimit < 1) {
      throw new Error("TOTEDB_MAX_EXPORT_BYTES must be a positive integer.");
    }
    const size = statSync(path).size;
    if (size > configuredLimit) {
      throw new Error(
        `Export is ${size} bytes, above the configured ${configuredLimit}-byte limit.`,
      );
    }
    const bytes = readFileSync(path);
    return {
      input: JSON.parse(bytes.toString("utf8")),
      fingerprint: createHash("sha256").update(bytes).digest("hex"),
    };
  } catch (error) {
    throw new Error(
      `Could not read JSON from ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function aggregateOpenAiReports(input: {
  inputName: string;
  inputFingerprint: string;
  dryRun: boolean;
  reports: ImportReport[];
  shardWarnings: Array<{ inputName: string; warnings: ImportWarning[] }>;
  archiveWarnings: ImportWarning[];
}): Record<string, unknown> {
  const numericFields: Array<keyof ImportReport> = [
    "threadsSeen",
    "threadsImported",
    "threadsUpdated",
    "threadsSkipped",
    "messagesImported",
    "messagesUpdated",
    "messagesUnchanged",
    "conflicts",
    "emptyMessagesSkipped",
    "warnings",
    "redactions",
    "attachmentReferences",
    "artifactContentsPreserved",
    "unsupportedItems",
    "degradedItems",
    "orphanedItems",
  ];
  const totals: Record<string, number> = {};
  for (const field of numericFields) {
    totals[field] = input.reports.reduce(
      (sum, report) => sum + Number(report[field] ?? 0),
      0,
    );
  }
  const contentTypeCounts: Record<string, number> = {};
  const branchCounts: Record<string, number> = {};
  for (const report of input.reports) {
    for (const [type, count] of Object.entries(report.contentTypeCounts)) {
      contentTypeCounts[type] = (contentTypeCounts[type] ?? 0) + count;
    }
    for (const [role, count] of Object.entries(report.branchCounts)) {
      branchCounts[role] = (branchCounts[role] ?? 0) + count;
    }
  }
  const warningDetails = [
    ...input.archiveWarnings,
    ...input.shardWarnings.flatMap(({ inputName, warnings }) =>
      warnings.map((warning) => ({ ...warning, inputName })),
    ),
  ];
  const fidelityStatus =
    input.reports.some((report) => report.fidelityStatus === "failure")
      ? "failure"
      : input.reports.some(
            (report) => report.fidelityStatus === "partial-success",
          ) || warningDetails.some((warning) => warning.severity !== "info")
        ? "partial-success"
        : "success";
  return {
    source: "openai",
    archive: true,
    inputName: input.inputName,
    inputFingerprint: input.inputFingerprint,
    parserVersion: OPENAI_PARSER_VERSION,
    dryRun: input.dryRun,
    shardCount: input.reports.length,
    fidelityStatus,
    ...totals,
    contentTypeCounts,
    branchCounts,
    shards: input.reports.map((report) => ({
      inputName: report.inputName,
      inputFingerprint: report.inputFingerprint,
      runId: report.runId,
      fidelityStatus: report.fidelityStatus,
      threadsSeen: report.threadsSeen,
      messagesImported: report.messagesImported,
      messagesUnchanged: report.messagesUnchanged,
      warnings: report.warnings,
    })),
    warningDetails,
  };
}

function formatImportReport(
  value: ReturnType<MemoryStore["getImportReport"]>,
  format: string,
): string {
  if (format === "json") return JSON.stringify(value, null, 2);
  const summary = value.report.summary as Record<string, unknown>;
  const lines = [
    `Run: ${String(value.report.id)}`,
    `Status: ${String(value.report.status)}`,
    `Fidelity: ${String(summary.fidelityStatus ?? "unknown")}`,
    `Provider: ${String(value.report.source)}`,
    `Input: ${String(value.report.inputName)}`,
    `Parser: ${String(value.report.parserVersion)}`,
    `Schema: ${String(value.report.schemaVersion)}`,
    `Threads imported: ${String(summary.threadsImported ?? 0)}`,
    `Threads updated: ${String(summary.threadsUpdated ?? 0)}`,
    `Messages imported: ${String(summary.messagesImported ?? 0)}`,
    `Messages updated: ${String(summary.messagesUpdated ?? 0)}`,
    `Messages unchanged: ${String(summary.messagesUnchanged ?? 0)}`,
    `Conflicts: ${String(summary.conflicts ?? 0)}`,
    `Redactions: ${String(value.report.redactionCount ?? 0)}`,
    `Warnings: ${value.warnings.length}`,
  ];
  if (format === "table") return lines.join("\n");
  if (format === "markdown") {
    return [
      `# ToteDB Import ${String(value.report.id)}`,
      "",
      ...lines.slice(1).map((line) => `- ${line}`),
      "",
      "## Item outcomes",
      "",
      "| Type | External ID | Outcome | Reason |",
      "| --- | --- | --- | --- |",
      ...value.items.map(
        (item) =>
          `| ${String(item.itemType)} | ${String(item.externalId ?? "")} | ${String(item.outcome)} | ${String(item.reasonCode ?? "")} |`,
      ),
    ].join("\n");
  }
  throw new Error("--format must be json, table, or markdown.");
}

async function handleDatabaseCommand(
  args: CliArgs,
  dbPath: string,
): Promise<boolean> {
  if (args.command !== "db") return false;
  const action = args.positionals[0];
  if (action === "status") {
    const store = new MemoryStore(dbPath, { migrate: false });
    try {
      const migrations = getMigrationStatus(store.db);
      process.stdout.write(
        `${JSON.stringify(
          {
            dbPath,
            currentVersion: migrations.at(-1)?.version ?? 0,
            latestVersion: LATEST_SCHEMA_VERSION,
            migrations,
          },
          null,
          2,
        )}\n`,
      );
    } finally {
      store.close();
    }
    return true;
  }
  if (action === "migrate") {
    const existed = existsSync(dbPath) && statSync(dbPath).size > 0;
    const store = new MemoryStore(dbPath, { migrate: false });
    try {
      let backupPath: string | null = null;
      if (existed) {
        backupPath = `${dbPath}.backup-${new Date()
          .toISOString()
          .replace(/[:.]/g, "-")}`;
        await store.db.backup(backupPath);
      }
      const migrations = migrateDatabase(store.db);
      const integrity = String(store.db.pragma("integrity_check", { simple: true }));
      if (integrity !== "ok") {
        throw new Error(`SQLite integrity check failed: ${integrity}`);
      }
      process.stdout.write(
        `${JSON.stringify({ dbPath, backupPath, integrity, migrations }, null, 2)}\n`,
      );
    } finally {
      store.close();
    }
    return true;
  }
  if (action === "migrate-legacy") {
    const source = resolve(args.required("from"));
    if (!existsSync(source)) throw new Error(`Legacy database not found: ${source}`);
    if (existsSync(dbPath) && statSync(dbPath).size > 0) {
      throw new Error(
        `Destination already exists; refusing to merge databases: ${dbPath}`,
      );
    }
    mkdirSync(dirname(dbPath), { recursive: true });
    copyFileSync(source, dbPath);
    const store = new MemoryStore(dbPath);
    try {
      const integrity = String(store.db.pragma("integrity_check", { simple: true }));
      if (integrity !== "ok") {
        throw new Error(`Migrated database integrity check failed: ${integrity}`);
      }
      process.stdout.write(
        `${JSON.stringify(
          {
            source,
            destination: dbPath,
            sourcePreserved: true,
            integrity,
            migrations: getMigrationStatus(store.db),
          },
          null,
          2,
        )}\n`,
      );
    } finally {
      store.close();
    }
    return true;
  }
  throw new Error("db requires status, migrate, or migrate-legacy.");
}

async function main(): Promise<void> {
  const args = new CliArgs(process.argv.slice(2));
  if (["help", "--help", "-h"].includes(args.command)) {
    process.stdout.write(HELP);
    return;
  }

  const config = loadConfig({
    ...(args.optional("db") ? { dbPath: args.optional("db") } : {}),
    ...(args.optional("host") ? { host: args.optional("host") } : {}),
    ...(args.optional("port") ? { port: args.number("port", 8787) } : {}),
  });

  if (await handleDatabaseCommand(args, config.dbPath)) return;

  if (args.command === "validate") {
    const inputPath = args.positionals[0];
    if (!inputPath) throw new Error("validate requires an export path.");
    const provider = args.required("provider");
    const resolvedPath = resolve(inputPath);
    if (provider === "openai") {
      const archive = discoverOpenAiArchive(resolvedPath);
      const shardResults = archive.files.map((file) => {
        const loaded = readJsonWithFingerprint(file.path);
        const parsed = parseOpenAiExport(loaded.input);
        return {
          inputName: file.path,
          name: file.name,
          fingerprint: loaded.fingerprint,
          threads: parsed.threads.length,
          messages: parsed.threads.reduce(
            (total, thread) => total + thread.messages.length,
            0,
          ),
          warnings: parsed.warnings,
        };
      });
      const warnings = [
        ...archive.warnings,
        ...shardResults.flatMap((shard) =>
          shard.warnings.map((warning) => ({
            ...warning,
            inputName: shard.inputName,
          })),
        ),
      ];
      if (!archive.directory && shardResults.length === 1) {
        const shard = shardResults[0];
        if (!shard) throw new Error("OpenAI input discovery returned no files.");
        process.stdout.write(
          `${JSON.stringify(
            {
              provider,
              fingerprint: shard.fingerprint,
              threads: shard.threads,
              messages: shard.messages,
              warnings,
            },
            null,
            2,
          )}\n`,
        );
        if (warnings.some((warning) => warning.severity !== "info")) {
          process.exitCode = 2;
        }
        return;
      }
      process.stdout.write(
        `${JSON.stringify(
          {
            provider,
            archive: archive.directory,
            fingerprint: fingerprintOpenAiArchive(
              shardResults.map((shard) => ({
                name: shard.name,
                fingerprint: shard.fingerprint,
              })),
            ),
            shardCount: shardResults.length,
            threads: shardResults.reduce(
              (total, shard) => total + shard.threads,
              0,
            ),
            messages: shardResults.reduce(
              (total, shard) => total + shard.messages,
              0,
            ),
            shards: shardResults.map(({ warnings: _warnings, ...shard }) =>
              shard,
            ),
            warnings,
          },
          null,
          2,
        )}\n`,
      );
      if (warnings.some((warning) => warning.severity !== "info")) {
        process.exitCode = 2;
      }
      return;
    }
    if (provider !== "claude") {
      throw new Error("--provider must be openai or claude.");
    }
    const loaded = readJsonWithFingerprint(resolvedPath);
    const parsed = parseClaudeExport(loaded.input);
    process.stdout.write(
      `${JSON.stringify(
        {
          provider,
          fingerprint: loaded.fingerprint,
          threads: parsed.threads.length,
          messages: parsed.threads.reduce(
            (total, thread) => total + thread.messages.length,
            0,
          ),
          warnings: parsed.warnings,
        },
        null,
        2,
      )}\n`,
    );
    if (parsed.warnings.some((warning) => warning.severity !== "info")) {
      process.exitCode = 2;
    }
    return;
  }

  if (
    args.command === "assignment" &&
    args.positionals[0] === "validate"
  ) {
    const inputPath = args.positionals[1];
    if (!inputPath) {
      throw new Error("assignment validate requires a JSON path.");
    }
    const loaded = readJsonWithFingerprint(resolve(inputPath));
    const assignment = parseClaudeProjectAssignment(loaded.input);
    process.stdout.write(
      `${JSON.stringify(
        {
          valid: true,
          fingerprint: loaded.fingerprint,
          projects: assignment.projects.length,
          conversations: assignment.projects.reduce(
            (total, project) => total + project.conversationIds.length,
            0,
          ),
          assignmentSource: "user-supplied",
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  const store = new MemoryStore(config.dbPath);
  let keepStoreOpen = false;

  try {
    const subcommand = args.positionals[0];
    const route = ["project", "import", "memory"].includes(args.command)
      ? `${args.command}:${subcommand ?? ""}`
      : `${args.command}:`;
    switch (route) {
      case "project:create":
      case "project-create:": {
        const project = store.createProject({
          workspaceName: args.required("workspace"),
          name: args.required("name"),
          ...(args.optional("summary")
            ? { summary: args.optional("summary") }
            : {}),
          ...(args.optional("instructions")
            ? { instructions: args.optional("instructions") }
            : {}),
          tags: (args.optional("tags") ?? "")
            .split(",")
            .map((tag) => tag.trim())
            .filter(Boolean),
        });
        process.stdout.write(`${JSON.stringify(project, null, 2)}\n`);
        break;
      }

      case "project:list":
      case "project-list:": {
        const projects = store.listProjects(
          args.optional("query"),
          args.number("limit", 50),
        );
        process.stdout.write(`${JSON.stringify(projects, null, 2)}\n`);
        break;
      }

      case "import:openai":
      case "import:claude":
      case "import-openai:":
      case "import-claude:": {
        const grouped = args.command === "import";
        const provider = grouped
          ? subcommand
          : args.command === "import-openai"
            ? "openai"
            : "claude";
        const inputPath = grouped ? args.positionals[1] : args.positionals[0];
        if (!inputPath) throw new Error(`import ${provider} requires a JSON path.`);
        const resolvedPath = resolve(inputPath);
        if (provider === "openai") {
          const archive = discoverOpenAiArchive(resolvedPath);
          const loadedShards = archive.files.map((file) => ({
            file,
            loaded: readJsonWithFingerprint(file.path),
          }));
          const reports: ImportReport[] = [];
          const shardWarnings: Array<{
            inputName: string;
            warnings: ImportWarning[];
          }> = [];
          for (const { file, loaded } of loadedShards) {
            const parsed = parseOpenAiExport(loaded.input);
            const report = store.importThreads({
              projectId: args.required("project"),
              source: parsed.source,
              inputName: file.path,
              inputFingerprint: loaded.fingerprint,
              parserVersion: OPENAI_PARSER_VERSION,
              warnings: parsed.warnings,
              redactionCount: parsed.redactions,
              rawPayloadPreservation: "scoped",
              threads: parsed.threads,
              dryRun: args.boolean("dry-run"),
            });
            reports.push(report);
            shardWarnings.push({
              inputName: file.path,
              warnings: parsed.warnings,
            });
          }
          if (!archive.directory && reports.length === 1) {
            const report = reports[0];
            const warnings = shardWarnings[0]?.warnings ?? [];
            process.stdout.write(
              `${JSON.stringify({ ...report, warningDetails: warnings }, null, 2)}\n`,
            );
          } else {
            const aggregate = aggregateOpenAiReports({
              inputName: resolvedPath,
              inputFingerprint: fingerprintOpenAiArchive(
                loadedShards.map(({ file, loaded }) => ({
                  name: file.name,
                  fingerprint: loaded.fingerprint,
                })),
              ),
              dryRun: args.boolean("dry-run"),
              reports,
              shardWarnings,
              archiveWarnings: archive.warnings,
            });
            process.stdout.write(`${JSON.stringify(aggregate, null, 2)}\n`);
          }
          const allWarnings = [
            ...archive.warnings,
            ...shardWarnings.flatMap((entry) => entry.warnings),
          ];
          if (
            reports.some((report) => report.conflicts > 0) ||
            allWarnings.some((warning) => warning.severity !== "info")
          ) {
            process.exitCode = 2;
          }
          break;
        }
        const loaded = readJsonWithFingerprint(resolvedPath);
        const parsed = parseClaudeExport(loaded.input);
        const report = store.importThreads({
          projectId: args.required("project"),
          source: parsed.source,
          inputName: resolvedPath,
          inputFingerprint: loaded.fingerprint,
          parserVersion:
            CLAUDE_PARSER_VERSION,
          warnings: parsed.warnings,
          redactionCount: parsed.redactions,
          rawPayloadPreservation: "scoped",
          threads: parsed.threads,
          dryRun: args.boolean("dry-run"),
        });
        process.stdout.write(
          `${JSON.stringify({ ...report, warningDetails: parsed.warnings }, null, 2)}\n`,
        );
        if (
          report.conflicts > 0 ||
          parsed.warnings.some((warning) => warning.severity !== "info")
        ) {
          process.exitCode = 2;
        }
        break;
      }

      case "import:report": {
        const runId = args.positionals[1];
        if (!runId) throw new Error("import report requires a run ID.");
        const output = formatImportReport(
          store.getImportReport(runId),
          args.optional("format") ?? "table",
        );
        const outputPath = args.optional("output");
        if (outputPath) {
          writeFileSync(resolve(outputPath), `${output}\n`, "utf8");
        } else {
          process.stdout.write(`${output}\n`);
        }
        break;
      }

      case "search:": {
        const query = args.positionals.join(" ").trim();
        if (!query) throw new Error("search requires a query.");
        const projectId = args.optional("project");
        const provider = args.optional("provider");
        if (
          provider &&
          !["openai", "claude", "generic"].includes(provider)
        ) {
          throw new Error("--provider must be openai, claude, or generic.");
        }
        const results = store.searchMemory({
          query,
          limit: args.number("limit", 8),
          includeAlternates: args.boolean("include-alternates"),
          ...(projectId ? { projectId } : {}),
          ...(provider
            ? { source: provider as "openai" | "claude" | "generic" }
            : {}),
          ...(args.optional("role") ? { role: args.optional("role") } : {}),
        });
        process.stdout.write(`${formatSearchResults(results)}\n`);
        break;
      }

      case "brief:": {
        const brief = store.getProjectBrief(args.required("project"));
        process.stdout.write(`${formatBrief(brief)}\n`);
        break;
      }

      case "memory:save":
      case "save:": {
        const kind = args.required("kind");
        if (
          ![
            "decision",
            "insight",
            "constraint",
            "todo",
            "status",
            "handoff",
          ].includes(kind)
        ) {
          throw new Error(`Unsupported memory kind: ${kind}`);
        }
        const saved = store.saveMemory({
          projectId: args.required("project"),
          kind: kind as MemoryKind,
          title: args.required("title"),
          content: args.required("content"),
          createdBy: "cli",
          ...(args.optional("supersedes")
            ? { supersedesMemoryId: args.optional("supersedes") }
            : {}),
        });
        process.stdout.write(`${JSON.stringify(saved, null, 2)}\n`);
        break;
      }

      case "serve:": {
        const transport = args.optional("transport") ?? "stdio";
        keepStoreOpen = true;
        if (transport === "stdio") {
          await serveStdio(store);
        } else if (transport === "http") {
          const httpServer = await serveHttp(store, config);
          const shutdown = (): void => {
            httpServer.close(() => store.close());
          };
          process.once("SIGINT", shutdown);
          process.once("SIGTERM", shutdown);
        } else {
          throw new Error("--transport must be stdio or http.");
        }
        break;
      }

      default:
        throw new Error(`Unknown command.\n\n${HELP}`);
    }
  } finally {
    if (!keepStoreOpen) store.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `ToteDB error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
