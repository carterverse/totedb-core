import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { getMigrationStatus, migrateDatabase } from "./migrations.js";
import { chunkText, toFtsQuery } from "../search/chunk.js";
import type {
  ContentPart,
  ImportReport,
  ImportWarning,
  ImportedMessage,
  ImportedThread,
  MemoryKind,
  Project,
  ProjectBrief,
  SearchResult,
} from "../types.js";

type Row = Record<string, unknown>;

function nowIso(): string {
  return new Date().toISOString();
}

function slugify(value: string): string {
  const slug = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 72);
  return slug || `project-${randomUUID().slice(0, 8)}`;
}

function jsonArray(value: unknown): string[] {
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function mapProject(row: Row): Project {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    workspaceName: String(row.workspace_name),
    name: String(row.name),
    slug: String(row.slug),
    summary: String(row.summary ?? ""),
    instructions: String(row.instructions ?? ""),
    tags: jsonArray(row.tags_json),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function epochToIso(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) {
    const date = new Date(value);
    if (!Number.isNaN(date.valueOf())) return date.toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const milliseconds = value < 10_000_000_000 ? value * 1_000 : value;
    const date = new Date(milliseconds);
    if (!Number.isNaN(date.valueOf())) return date.toISOString();
  }
  return undefined;
}

export class MemoryStore {
  readonly db: Database.Database;

  constructor(readonly dbPath: string, options: { migrate?: boolean } = {}) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    if (options.migrate !== false) {
      migrateDatabase(this.db);
    }
  }

  close(): void {
    this.db.close();
  }

  createProject(input: {
    workspaceName: string;
    name: string;
    summary?: string;
    instructions?: string;
    tags?: string[];
  }): Project {
    const timestamp = nowIso();
    const workspaceName = input.workspaceName.trim();
    const name = input.name.trim();
    if (!workspaceName || !name) {
      throw new Error("Workspace and project names are required.");
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      let workspace = this.db
        .prepare("SELECT id FROM workspaces WHERE name = ? COLLATE NOCASE")
        .get(workspaceName) as Row | undefined;

      if (!workspace) {
        const workspaceId = randomUUID();
        this.db
          .prepare(
            "INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)",
          )
          .run(workspaceId, workspaceName, timestamp);
        workspace = { id: workspaceId };
      }

      const workspaceId = String(workspace.id);
      const baseSlug = slugify(name);
      let slug = baseSlug;
      let suffix = 2;
      while (
        this.db
          .prepare(
            "SELECT 1 FROM projects WHERE workspace_id = ? AND slug = ?",
          )
          .get(workspaceId, slug)
      ) {
        slug = `${baseSlug}-${suffix}`;
        suffix += 1;
      }

      const projectId = randomUUID();
      this.db
        .prepare(
          `INSERT INTO projects
            (id, workspace_id, name, slug, summary, instructions, tags_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          projectId,
          workspaceId,
          name,
          slug,
          input.summary?.trim() ?? "",
          input.instructions?.trim() ?? "",
          JSON.stringify(input.tags ?? []),
          timestamp,
          timestamp,
        );
      this.db.exec("COMMIT");
      return this.getProject(projectId);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listProjects(query?: string, limit = 50): Project[] {
    const boundedLimit = Math.max(1, Math.min(limit, 200));
    const params: Array<string | number> = [];
    let where = "";
    if (query?.trim()) {
      where =
        "WHERE p.name LIKE ? ESCAPE '\\' OR p.summary LIKE ? ESCAPE '\\' OR w.name LIKE ? ESCAPE '\\'";
      const escaped = query
        .trim()
        .replaceAll("\\", "\\\\")
        .replaceAll("%", "\\%")
        .replaceAll("_", "\\_");
      params.push(`%${escaped}%`, `%${escaped}%`, `%${escaped}%`);
    }
    params.push(boundedLimit);
    const rows = this.db
      .prepare(
        `SELECT p.*, w.name AS workspace_name
         FROM projects p
         JOIN workspaces w ON w.id = p.workspace_id
         ${where}
         ORDER BY p.updated_at DESC
         LIMIT ?`,
      )
      .all(...params) as Row[];
    return rows.map(mapProject);
  }

  getProject(idOrSlug: string): Project {
    const row = this.db
      .prepare(
        `SELECT p.*, w.name AS workspace_name
         FROM projects p
         JOIN workspaces w ON w.id = p.workspace_id
         WHERE p.id = ? OR p.slug = ?
         ORDER BY CASE WHEN p.id = ? THEN 0 ELSE 1 END
         LIMIT 1`,
      )
      .get(idOrSlug, idOrSlug, idOrSlug) as Row | undefined;
    if (!row) throw new Error(`Project not found: ${idOrSlug}`);
    return mapProject(row);
  }

  importThreads(input: {
    projectId: string;
    source: ImportedThread["source"];
    inputName: string;
    threads: ImportedThread[];
    inputFingerprint?: string;
    parserVersion?: string;
    warnings?: ImportWarning[];
    redactionCount?: number;
    rawPayloadPreservation?: "scoped" | "none";
    dryRun?: boolean;
  }): ImportReport {
    const project = this.getProject(input.projectId);
    const runId = randomUUID();
    const startedAt = nowIso();
    const contentTypeCounts: Record<string, number> = {};
    const branchIds: Record<
      "canonical" | "alternate" | "orphan" | "unknown",
      Set<string>
    > = {
      canonical: new Set(),
      alternate: new Set(),
      orphan: new Set(),
      unknown: new Set(),
    };
    let attachmentReferences = 0;
    let artifactContentsPreserved = 0;
    let unsupportedItems = 0;
    let orphanedItems = 0;
    for (const thread of input.threads) {
      for (const message of thread.messages) {
        const role = message.pathRole ?? "unknown";
        branchIds[role].add(message.branchId ?? `${thread.externalId}:${role}`);
        if (role === "orphan") orphanedItems += 1;
        for (const part of message.contentParts ?? []) {
          contentTypeCounts[part.type] =
            (contentTypeCounts[part.type] ?? 0) + 1;
          if (
            part.type === "image_reference" ||
            part.type === "audio_reference" ||
            part.type === "file_reference"
          ) {
            attachmentReferences += 1;
          }
          if (part.type === "unknown") unsupportedItems += 1;
          if (
            part.type === "file_content" ||
            (part.type === "artifact" && part.value !== undefined)
          ) {
            artifactContentsPreserved += 1;
          }
        }
      }
    }
    const report: ImportReport = {
      runId,
      source: input.source,
      projectId: project.id,
      inputName: input.inputName,
      ...(input.inputFingerprint
        ? { inputFingerprint: input.inputFingerprint }
        : {}),
      parserVersion: input.parserVersion ?? "unknown",
      dryRun: input.dryRun ?? false,
      threadsSeen: input.threads.length,
      threadsImported: 0,
      threadsUpdated: 0,
      threadsSkipped: 0,
      messagesImported: 0,
      messagesUpdated: 0,
      messagesUnchanged: 0,
      conflicts: 0,
      emptyMessagesSkipped: 0,
      warnings: input.warnings?.length ?? 0,
      redactions: input.redactionCount ?? 0,
      rawPayloadPreservation: input.rawPayloadPreservation ?? "scoped",
      contentTypeCounts,
      branchCounts: {
        canonical: branchIds.canonical.size,
        alternate: branchIds.alternate.size,
        orphan: branchIds.orphan.size,
        unknown: branchIds.unknown.size,
      },
      attachmentReferences,
      artifactContentsPreserved,
      unsupportedItems,
      degradedItems:
        (input.warnings ?? []).filter(
          (warning) => warning.severity !== "info",
        ).length + unsupportedItems,
      orphanedItems,
      fidelityStatus: "success",
      startedAt,
    };

    try {
      this.db.exec("BEGIN IMMEDIATE");
      this.db
        .prepare(
          `INSERT INTO ingest_runs
            (id, source, project_id, input_name, input_fingerprint, parser_version,
             dry_run, warnings_json, redaction_count, raw_payload_preservation,
             started_at, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running')`,
        )
        .run(
          runId,
          input.source,
          project.id,
          input.inputName,
          input.inputFingerprint ?? null,
          input.parserVersion ?? "unknown",
          input.dryRun ? 1 : 0,
          JSON.stringify(input.warnings ?? []),
          input.redactionCount ?? 0,
          input.rawPayloadPreservation ?? "scoped",
          startedAt,
        );

      const recordItem = (
        itemType: string,
        externalId: string | undefined,
        outcome: string,
        reasonCode?: string,
        detail: Record<string, unknown> = {},
      ): void => {
        this.db
          .prepare(
            `INSERT INTO import_items
              (ingest_run_id, item_type, external_id, outcome, reason_code, detail_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            runId,
            itemType,
            externalId ?? null,
            outcome,
            reasonCode ?? null,
            JSON.stringify(detail),
            nowIso(),
          );
      };

      for (const thread of input.threads) {
        const existing = this.db
          .prepare(
            `SELECT id, title, metadata_json FROM threads
             WHERE source = ? AND external_id = ? AND project_id = ?`,
          )
          .get(input.source, thread.externalId, project.id) as Row | undefined;
        const threadId = existing ? String(existing.id) : randomUUID();
        let threadChanged = !existing;
        if (!existing) {
          this.db
            .prepare(
              `INSERT INTO threads
                (id, project_id, source, external_id, title, created_at, updated_at,
                 metadata_json, imported_at, canonical_provider_node_id,
                 canonical_path_source, last_import_run_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              threadId,
              project.id,
              input.source,
              thread.externalId,
              thread.title || "Untitled conversation",
              epochToIso(thread.createdAt) ?? null,
              epochToIso(thread.updatedAt) ?? null,
              JSON.stringify(thread.metadata ?? {}),
              startedAt,
              thread.canonicalNodeId ?? null,
              thread.canonicalPathSource ?? "none",
              runId,
            );
        } else {
          this.db
            .prepare(
              `UPDATE threads
               SET title = ?, updated_at = COALESCE(?, updated_at),
                   metadata_json = ?, canonical_provider_node_id = ?,
                   canonical_path_source = ?, last_import_run_id = ?
               WHERE id = ?`,
            )
            .run(
              thread.title || "Untitled conversation",
              epochToIso(thread.updatedAt) ?? null,
              JSON.stringify(thread.metadata ?? {}),
              thread.canonicalNodeId ?? null,
              thread.canonicalPathSource ?? "none",
              runId,
              threadId,
            );
        }

        for (const [sequenceNo, message] of thread.messages.entries()) {
          const content = message.content.trim();
          if (!content) {
            report.emptyMessagesSkipped += 1;
            recordItem(
              "message",
              message.externalId,
              "skipped",
              "empty_content",
            );
            continue;
          }
          const existingMessage = this.db
            .prepare(
              `SELECT id, role, content, content_fingerprint, path_role,
                      lifecycle_state, parent_external_id,
                      parent_provider_node_id, metadata_json
               FROM messages
               WHERE thread_id = ?
                 AND (
                   (? IS NOT NULL AND provider_node_id = ?)
                   OR external_id = ?
                 )
               ORDER BY CASE WHEN provider_node_id = ? THEN 0 ELSE 1 END
               LIMIT 1`,
            )
            .get(
              threadId,
              message.providerNodeId ?? null,
              message.providerNodeId ?? null,
              message.externalId,
              message.providerNodeId ?? null,
            ) as Row | undefined;

          if (existingMessage) {
            if (
              String(existingMessage.content) !== content ||
              String(existingMessage.role) !== message.role
            ) {
              report.conflicts += 1;
              recordItem(
                "message",
                message.externalId,
                "conflict",
                "identity_content_mismatch",
                {
                  providerNodeId: message.providerNodeId ?? null,
                  storedFingerprint:
                    existingMessage.content_fingerprint ?? null,
                  incomingFingerprint:
                    message.contentFingerprint ?? null,
                },
              );
              continue;
            }
            const branchStatusChanged =
              String(existingMessage.path_role ?? "unknown") !==
                (message.pathRole ?? "unknown") ||
              String(existingMessage.lifecycle_state ?? "unknown") !==
                (message.lifecycleState ?? "unknown");
            const metadataChanged =
              String(existingMessage.parent_external_id ?? "") !==
                (message.parentExternalId ?? "") ||
              String(existingMessage.parent_provider_node_id ?? "") !==
                (message.parentProviderNodeId ?? "") ||
              String(existingMessage.metadata_json ?? "{}") !==
                JSON.stringify(message.metadata ?? {});
            this.db
              .prepare(
                `UPDATE messages
                 SET parent_external_id = ?, parent_provider_node_id = ?,
                     provider_message_id = ?, branch_id = ?, path_role = ?,
                     lifecycle_state = ?, source_import_run_id = ?,
                     source_locator = ?, metadata_json = ?
                 WHERE id = ?`,
              )
              .run(
                message.parentExternalId ?? null,
                message.parentProviderNodeId ?? null,
                message.providerMessageId ?? null,
                message.branchId ?? null,
                message.pathRole ?? "unknown",
                message.lifecycleState ?? "unknown",
                runId,
                message.sourceLocator ?? null,
                JSON.stringify(message.metadata ?? {}),
                String(existingMessage.id),
              );
            this.upsertBranch({
              threadId,
              runId,
              branchId: message.branchId,
              providerNodeId: message.providerNodeId,
              pathRole: message.pathRole,
              lifecycleState: message.lifecycleState,
            });
            this.upsertProviderNode({
              threadId,
              runId,
              messageId: String(existingMessage.id),
              message,
            });
            if (branchStatusChanged || metadataChanged) {
              report.messagesUpdated += 1;
              threadChanged = true;
              recordItem(
                "message",
                message.externalId,
                "updated",
                branchStatusChanged
                  ? "branch_status_update"
                  : "metadata_only_update",
              );
            } else {
              report.messagesUnchanged += 1;
              recordItem("message", message.externalId, "unchanged");
            }
            continue;
          }

          const messageId = randomUUID();
          const createdAt = epochToIso(message.createdAt);
          this.upsertBranch({
            threadId,
            runId,
            branchId: message.branchId,
            providerNodeId: message.providerNodeId,
            pathRole: message.pathRole,
            lifecycleState: message.lifecycleState,
          });
          this.db
            .prepare(
              `INSERT INTO messages
                (id, thread_id, external_id, parent_external_id, provider_node_id,
                 parent_provider_node_id, provider_message_id, branch_id, path_role,
                 lifecycle_state, role, content, content_fingerprint, created_at,
                 sequence_no, source_import_run_id, source_locator, metadata_json)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              messageId,
              threadId,
              message.externalId,
              message.parentExternalId ?? null,
              message.providerNodeId ?? null,
              message.parentProviderNodeId ?? null,
              message.providerMessageId ?? null,
              message.branchId ?? null,
              message.pathRole ?? "unknown",
              message.lifecycleState ?? "unknown",
              message.role,
              content,
              message.contentFingerprint ?? null,
              createdAt ?? null,
              sequenceNo,
              runId,
              message.sourceLocator ?? null,
              JSON.stringify(message.metadata ?? {}),
            );
          this.upsertProviderNode({
            threadId,
            runId,
            messageId,
            message,
          });
          const storedParts = this.insertContentParts(
            messageId,
            message.contentParts ?? [],
          );
          this.insertArtifacts({
            projectId: project.id,
            threadId,
            messageId,
            source: input.source,
            message,
          });
          if (storedParts.length > 0) {
            for (const part of storedParts) {
              if (!part.text.trim()) continue;
              this.insertChunks({
                projectId: project.id,
                threadId,
                messageId,
                contentPartId: part.id,
                content: part.text,
                createdAt: createdAt ?? startedAt,
                source: input.source,
                runId,
                branchId: message.branchId,
                pathRole: message.pathRole,
                sourceLocator: `${message.sourceLocator ?? "message"}.contentParts[${part.ordinal}]`,
              });
            }
          } else {
            this.insertChunks({
              projectId: project.id,
              threadId,
              messageId,
              content,
              createdAt: createdAt ?? startedAt,
              source: input.source,
              runId,
              branchId: message.branchId,
              pathRole: message.pathRole,
              sourceLocator: message.sourceLocator,
            });
          }
          report.messagesImported += 1;
          threadChanged = true;
          recordItem("message", message.externalId, "imported");
        }
        if (!existing) {
          report.threadsImported += 1;
          recordItem("thread", thread.externalId, "imported");
        } else if (threadChanged) {
          report.threadsUpdated += 1;
          recordItem("thread", thread.externalId, "updated");
        } else {
          report.threadsSkipped += 1;
          recordItem("thread", thread.externalId, "unchanged");
        }
      }

      this.db
        .prepare("UPDATE projects SET updated_at = ? WHERE id = ?")
        .run(nowIso(), project.id);
      report.completedAt = nowIso();
      report.fidelityStatus =
        report.conflicts > 0 ||
        report.degradedItems > 0 ||
        report.orphanedItems > 0
          ? "partial-success"
          : "success";
      this.db
        .prepare(
          `UPDATE ingest_runs
           SET completed_at = ?, status = 'completed', report_json = ?
           WHERE id = ?`,
        )
        .run(report.completedAt, JSON.stringify(report), runId);
      if (input.dryRun) {
        this.db.exec("ROLLBACK");
      } else {
        this.db.exec("COMMIT");
      }
      return report;
    } catch (error) {
      report.fidelityStatus = "failure";
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // The transaction may already have rolled back.
      }
      if (!input.dryRun) {
        this.db
          .prepare(
            `INSERT INTO ingest_runs
              (id, source, project_id, input_name, input_fingerprint, parser_version,
               dry_run, warnings_json, redaction_count, raw_payload_preservation,
               started_at, completed_at, status,
               report_json, error_text)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'failed', ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               completed_at = excluded.completed_at,
               status = excluded.status,
               report_json = excluded.report_json,
               error_text = excluded.error_text`,
          )
          .run(
            runId,
            input.source,
            project.id,
            input.inputName,
            input.inputFingerprint ?? null,
            input.parserVersion ?? "unknown",
            JSON.stringify(input.warnings ?? []),
            input.redactionCount ?? 0,
            input.rawPayloadPreservation ?? "scoped",
            startedAt,
            nowIso(),
            JSON.stringify(report),
            error instanceof Error ? error.message : String(error),
          );
      }
      throw error;
    }
  }

  saveMemory(input: {
    projectId: string;
    kind: MemoryKind;
    title: string;
    content: string;
    createdBy?: string;
    sourceThreadId?: string;
    supersedesMemoryId?: string;
    metadata?: Record<string, unknown>;
  }): { id: string; createdAt: string } {
    const project = this.getProject(input.projectId);
    const title = input.title.trim();
    const content = input.content.trim();
    if (!title || !content) {
      throw new Error("Memory title and content are required.");
    }

    const id = randomUUID();
    const createdAt = nowIso();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO memory_entries
            (id, project_id, kind, title, content, source_thread_id, created_at, created_by, metadata_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          project.id,
          input.kind,
          title,
          content,
          input.sourceThreadId ?? null,
          createdAt,
          input.createdBy?.trim() || "mcp-client",
          JSON.stringify(input.metadata ?? {}),
        );
      if (input.supersedesMemoryId) {
        const previous = this.db
          .prepare(
            "SELECT project_id FROM memory_entries WHERE id = ?",
          )
          .get(input.supersedesMemoryId) as Row | undefined;
        if (!previous) {
          throw new Error(
            `Memory entry not found: ${input.supersedesMemoryId}`,
          );
        }
        if (String(previous.project_id) !== project.id) {
          throw new Error("A memory entry can only supersede memory in the same project.");
        }
        this.db
          .prepare(
            `INSERT INTO memory_supersessions
              (previous_memory_entry_id, superseding_memory_entry_id, created_at)
             VALUES (?, ?, ?)`,
          )
          .run(input.supersedesMemoryId, id, createdAt);
      }
      this.insertChunks({
        projectId: project.id,
        memoryEntryId: id,
        content: `${title}\n\n${content}`,
        createdAt,
      });
      this.db
        .prepare("UPDATE projects SET updated_at = ? WHERE id = ?")
        .run(createdAt, project.id);
      this.db.exec("COMMIT");
      return { id, createdAt };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  searchMemory(input: {
    query: string;
    projectId?: string;
    limit?: number;
    includeAlternates?: boolean;
    source?: ImportedThread["source"];
    role?: string;
  }): SearchResult[] {
    const ftsQuery = toFtsQuery(input.query);
    const limit = Math.max(1, Math.min(input.limit ?? 8, 50));
    const params: Array<string | number> = [ftsQuery];
    const projectFilter = input.projectId
      ? "AND c.project_id = ?"
      : "";
    if (input.projectId) {
      params.push(this.getProject(input.projectId).id);
    }
    const branchFilter = input.includeAlternates
      ? ""
      : "AND (c.memory_entry_id IS NOT NULL OR c.path_role IS NULL OR c.path_role IN ('canonical','unknown'))";
    const sourceFilter = input.source ? "AND c.source = ?" : "";
    if (input.source) params.push(input.source);
    const roleFilter = input.role ? "AND m.role = ?" : "";
    if (input.role) params.push(input.role);
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT
           c.id AS chunk_id,
           c.project_id,
           p.name AS project_name,
           c.thread_id,
           t.title AS thread_title,
           c.memory_entry_id,
           me.kind AS memory_kind,
           m.role AS message_role,
           c.source,
           m.provider_node_id,
           c.content_part_id,
           c.branch_id,
           c.path_role,
           c.source_locator,
           c.created_at,
           c.content,
           snippet(chunks_fts, 0, '[', ']', ' … ', 28) AS result_snippet,
           bm25(chunks_fts, 2.0, 0.0, 0.0, 0.0, 0.0) AS rank
         FROM chunks_fts
         JOIN chunks c ON c.id = chunks_fts.rowid
         JOIN projects p ON p.id = c.project_id
         LEFT JOIN threads t ON t.id = c.thread_id
         LEFT JOIN messages m ON m.id = c.message_id
         LEFT JOIN memory_entries me ON me.id = c.memory_entry_id
         WHERE chunks_fts MATCH ?
         ${projectFilter}
         ${branchFilter}
         ${sourceFilter}
         ${roleFilter}
         ORDER BY rank
         LIMIT ?`,
      )
      .all(...params) as Row[];

    return rows.map((row) => ({
      chunkId: Number(row.chunk_id),
      projectId: String(row.project_id),
      projectName: String(row.project_name),
      threadId: row.thread_id ? String(row.thread_id) : null,
      threadTitle: row.thread_title ? String(row.thread_title) : null,
      memoryEntryId: row.memory_entry_id
        ? String(row.memory_entry_id)
        : null,
      memoryKind: row.memory_kind
        ? (String(row.memory_kind) as MemoryKind)
        : null,
      messageRole: row.message_role ? String(row.message_role) : null,
      source: row.source
        ? (String(row.source) as ImportedThread["source"])
        : null,
      providerNodeId: row.provider_node_id
        ? String(row.provider_node_id)
        : null,
      contentPartId: row.content_part_id
        ? String(row.content_part_id)
        : null,
      branchId: row.branch_id ? String(row.branch_id) : null,
      pathRole: row.path_role
        ? (String(row.path_role) as SearchResult["pathRole"])
        : null,
      sourceLocator: row.source_locator
        ? String(row.source_locator)
        : null,
      createdAt: String(row.created_at),
      content: String(row.content),
      snippet: String(row.result_snippet ?? row.content),
      rank: Number(row.rank),
    }));
  }

  getProjectBrief(
    projectId: string,
    options: { memoryLimit?: number; recentMessageLimit?: number } = {},
  ): ProjectBrief {
    const project = this.getProject(projectId);
    const memoryLimit = Math.max(1, Math.min(options.memoryLimit ?? 20, 100));
    const recentMessageLimit = Math.max(
      1,
      Math.min(options.recentMessageLimit ?? 12, 100),
    );
    const memory = this.db
      .prepare(
        `SELECT me.id, me.kind, me.title, me.content, me.created_at, me.created_by
         FROM memory_entries me
         LEFT JOIN memory_supersessions ms
           ON ms.previous_memory_entry_id = me.id
         WHERE me.project_id = ?
           AND ms.previous_memory_entry_id IS NULL
         ORDER BY me.created_at DESC
         LIMIT ?`,
      )
      .all(project.id, memoryLimit) as Row[];
    const recentMessages = this.db
      .prepare(
        `SELECT
           m.thread_id,
           t.title AS thread_title,
           m.role,
           m.content,
           m.created_at
         FROM messages m
         JOIN threads t ON t.id = m.thread_id
         WHERE t.project_id = ?
           AND m.path_role IN ('canonical','unknown')
         ORDER BY COALESCE(m.created_at, t.updated_at, t.created_at, t.imported_at) DESC,
                  m.sequence_no DESC
         LIMIT ?`,
      )
      .all(project.id, recentMessageLimit) as Row[];
    const counts = this.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM threads WHERE project_id = ?) AS threads,
           (SELECT COUNT(*) FROM messages m JOIN threads t ON t.id = m.thread_id WHERE t.project_id = ?) AS messages,
           (SELECT COUNT(*) FROM memory_entries WHERE project_id = ?) AS memory_entries`,
      )
      .get(project.id, project.id, project.id) as Row;

    return {
      project,
      memory: memory.map((row) => ({
        id: String(row.id),
        kind: String(row.kind) as MemoryKind,
        title: String(row.title),
        content: String(row.content),
        createdAt: String(row.created_at),
        createdBy: String(row.created_by),
      })),
      recentMessages: recentMessages.map((row) => ({
        threadId: String(row.thread_id),
        threadTitle: String(row.thread_title),
        role: String(row.role),
        content: String(row.content),
        createdAt: row.created_at ? String(row.created_at) : null,
      })),
      counts: {
        threads: Number(counts.threads),
        messages: Number(counts.messages),
        memoryEntries: Number(counts.memory_entries),
      },
    };
  }

  getImportReport(runId: string): {
    report: Record<string, unknown>;
    warnings: unknown[];
    items: Array<Record<string, unknown>>;
  } {
    const run = this.db
      .prepare(
        `SELECT id, source, project_id, input_name, input_fingerprint,
                parser_version, dry_run, redaction_count,
                raw_payload_preservation, started_at, completed_at, status,
                report_json, warnings_json, error_text
         FROM ingest_runs
         WHERE id = ?`,
      )
      .get(runId) as Row | undefined;
    if (!run) throw new Error(`Import run not found: ${runId}`);
    const parseJson = (value: unknown, fallback: unknown): unknown => {
      if (typeof value !== "string") return fallback;
      try {
        return JSON.parse(value);
      } catch {
        return fallback;
      }
    };
    const items = this.db
      .prepare(
        `SELECT item_type, external_id, outcome, reason_code, detail_json, created_at
         FROM import_items
         WHERE ingest_run_id = ?
         ORDER BY id`,
      )
      .all(runId) as Row[];
    return {
      report: {
        id: String(run.id),
        source: String(run.source),
        projectId: String(run.project_id),
        inputName: String(run.input_name),
        inputFingerprint: run.input_fingerprint
          ? String(run.input_fingerprint)
          : null,
        parserVersion: String(run.parser_version),
        schemaVersion: getMigrationStatus(this.db).at(-1)?.version ?? 0,
        dryRun: Boolean(run.dry_run),
        redactionCount: Number(run.redaction_count),
        rawPayloadPreservation: String(run.raw_payload_preservation),
        startedAt: String(run.started_at),
        completedAt: run.completed_at ? String(run.completed_at) : null,
        status: String(run.status),
        summary: parseJson(run.report_json, {}),
        error: run.error_text ? String(run.error_text) : null,
      },
      warnings: parseJson(run.warnings_json, []) as unknown[],
      items: items.map((item) => ({
        itemType: String(item.item_type),
        externalId: item.external_id ? String(item.external_id) : null,
        outcome: String(item.outcome),
        reasonCode: item.reason_code ? String(item.reason_code) : null,
        detail: parseJson(item.detail_json, {}),
        createdAt: String(item.created_at),
      })),
    };
  }

  private upsertBranch(input: {
    threadId: string;
    runId: string;
    branchId?: string;
    providerNodeId?: string;
    pathRole?: ImportedMessage["pathRole"];
    lifecycleState?: ImportedMessage["lifecycleState"];
  }): void {
    if (!input.branchId) return;
    const timestamp = nowIso();
    this.db
      .prepare(
        `INSERT INTO branches
          (id, thread_id, path_role, lifecycle_state, root_provider_node_id,
           current_provider_node_id, source_import_run_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           path_role = excluded.path_role,
           lifecycle_state = excluded.lifecycle_state,
           current_provider_node_id = excluded.current_provider_node_id,
           source_import_run_id = excluded.source_import_run_id,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.branchId,
        input.threadId,
        input.pathRole ?? "unknown",
        input.lifecycleState ?? "unknown",
        input.providerNodeId ?? null,
        input.providerNodeId ?? null,
        input.runId,
        timestamp,
        timestamp,
      );
  }

  private upsertProviderNode(input: {
    threadId: string;
    runId: string;
    messageId: string;
    message: ImportedMessage;
  }): void {
    if (!input.message.providerNodeId) return;
    const timestamp = nowIso();
    const id = `${input.threadId}:${input.message.providerNodeId}`;
    this.db
      .prepare(
        `INSERT INTO provider_nodes
          (id, thread_id, provider_node_id, parent_provider_node_id,
           provider_message_id, message_id, branch_id, path_role,
           lifecycle_state, content_fingerprint, source_import_run_id,
           source_locator, raw_json, metadata_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id, provider_node_id) DO UPDATE SET
           parent_provider_node_id = excluded.parent_provider_node_id,
           provider_message_id = excluded.provider_message_id,
           message_id = excluded.message_id,
           branch_id = excluded.branch_id,
           path_role = excluded.path_role,
           lifecycle_state = excluded.lifecycle_state,
           source_import_run_id = excluded.source_import_run_id,
           source_locator = excluded.source_locator,
           raw_json = excluded.raw_json,
           metadata_json = excluded.metadata_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.threadId,
        input.message.providerNodeId,
        input.message.parentProviderNodeId ?? null,
        input.message.providerMessageId ?? null,
        input.messageId,
        input.message.branchId ?? null,
        input.message.pathRole ?? "unknown",
        input.message.lifecycleState ?? "unknown",
        input.message.contentFingerprint ?? null,
        input.runId,
        input.message.sourceLocator ?? null,
        input.message.rawRepresentation === undefined
          ? null
          : JSON.stringify(input.message.rawRepresentation),
        JSON.stringify(input.message.metadata ?? {}),
        timestamp,
        timestamp,
      );
  }

  private insertContentParts(
    messageId: string,
    parts: ContentPart[],
  ): Array<{ id: string; ordinal: number; text: string }> {
    const statement = this.db.prepare(
      `INSERT INTO content_parts
        (id, message_id, ordinal, part_type, text_content, reference,
         structured_json, raw_json, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}')`,
    );
    const stored: Array<{ id: string; ordinal: number; text: string }> = [];
    for (const [ordinal, part] of parts.entries()) {
      const id = `${messageId}:${ordinal}`;
      const textContent =
        part.type === "text" ||
        part.type === "markdown" ||
        part.type === "code" ||
        part.type === "execution_output" ||
        part.type === "file_content"
          ? part.text
          : "label" in part
            ? part.label
            : part.type === "unknown"
              ? part.description
              : null;
      const reference = "reference" in part ? part.reference ?? null : null;
      const structured =
        part.type === "structured_data" ||
        part.type === "tool_call" ||
        part.type === "tool_result" ||
        part.type === "image_metadata" ||
        part.type === "audio_metadata"
          ? JSON.stringify(part.value)
          : null;
      statement.run(
        id,
        messageId,
        ordinal,
        part.type,
        textContent,
        reference,
        structured,
        JSON.stringify(part),
      );
      if (textContent) stored.push({ id, ordinal, text: textContent });
    }
    return stored;
  }

  private insertArtifacts(input: {
    projectId: string;
    threadId: string;
    messageId: string;
    source: ImportedThread["source"];
    message: ImportedMessage;
  }): void {
    const parts = input.message.contentParts ?? [];
    for (const [ordinal, part] of parts.entries()) {
      if (
        part.type !== "file_reference" &&
        part.type !== "file_content" &&
        part.type !== "artifact"
      ) {
        continue;
      }
      const reference = "reference" in part ? part.reference : undefined;
      const name =
        "label" in part
          ? part.label
          : part.name ?? `Artifact ${ordinal + 1}`;
      const content =
        part.type === "file_content"
          ? part.text
          : part.type === "artifact" && typeof part.value === "string"
            ? part.value
            : undefined;
      const externalId =
        reference ?? `${input.message.externalId}:artifact:${ordinal}`;
      const checksum = content
        ? createHash("sha256").update(content).digest("hex")
        : null;
      this.db
        .prepare(
          `INSERT INTO artifacts
            (id, project_id, thread_id, message_id, source, external_id, name,
             checksum, source_locator, metadata_json, availability_state,
             created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)
           ON CONFLICT(project_id, source, external_id) DO NOTHING`,
        )
        .run(
          randomUUID(),
          input.projectId,
          input.threadId,
          input.messageId,
          input.source,
          externalId,
          name,
          checksum,
          `${input.message.sourceLocator ?? "message"}.contentParts[${ordinal}]`,
          content ? "content_present" : "reference_only",
          nowIso(),
        );
    }
  }

  private insertChunks(input: {
    projectId: string;
    threadId?: string;
    messageId?: string;
    contentPartId?: string;
    memoryEntryId?: string;
    content: string;
    createdAt: string;
    source?: ImportedThread["source"];
    runId?: string;
    branchId?: string;
    pathRole?: ImportedMessage["pathRole"];
    sourceLocator?: string;
  }): void {
    const insertChunk = this.db.prepare(
      `INSERT INTO chunks
        (project_id, thread_id, message_id, content_part_id, memory_entry_id,
         ordinal, content, created_at, source_import_run_id, source, branch_id,
         path_role, source_locator)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertFts = this.db.prepare(
      `INSERT INTO chunks_fts
        (rowid, content, project_id, thread_id, message_id, memory_entry_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );

    for (const chunk of chunkText(input.content)) {
      const result = insertChunk.run(
        input.projectId,
        input.threadId ?? null,
        input.messageId ?? null,
        input.contentPartId ?? null,
        input.memoryEntryId ?? null,
        chunk.ordinal,
        chunk.content,
        input.createdAt,
        input.runId ?? null,
        input.source ?? null,
        input.branchId ?? null,
        input.pathRole ?? null,
        input.sourceLocator ?? null,
      );
      insertFts.run(
        result.lastInsertRowid,
        chunk.content,
        input.projectId,
        input.threadId ?? null,
        input.messageId ?? null,
        input.memoryEntryId ?? null,
      );
    }
  }
}
