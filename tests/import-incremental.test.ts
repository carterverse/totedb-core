import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../src/db/store.js";
import { parseOpenAiExport, OPENAI_PARSER_VERSION } from "../src/ingest/openai.js";

function exportWithNodes(
  nodes: Record<string, unknown>,
  currentNode = "assistant-main",
) {
  return [
    {
      id: "conversation-incremental",
      title: "Incremental",
      current_node: currentNode,
      mapping: {
        root: {
          id: "root",
          parent: null,
          children: ["user-1"],
          message: null,
        },
        "user-1": {
          id: "user-1",
          parent: "root",
          children: Object.keys(nodes),
          message: {
            id: "message-user-1",
            author: { role: "user" },
            content: { content_type: "text", parts: ["Question"] },
          },
        },
        ...nodes,
      },
    },
  ];
}

function assistantNode(id: string, content: string) {
  return {
    id,
    parent: "user-1",
    children: [],
    message: {
      id: `message-${id}`,
      author: { role: "assistant" },
      content: { content_type: "text", parts: [content] },
    },
  };
}

describe("incremental imports", () => {
  let directory: string;
  let store: MemoryStore;
  let projectId: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "totedb-incremental-"));
    store = new MemoryStore(join(directory, "totedb.sqlite"));
    projectId = store.createProject({
      workspaceName: "Test",
      name: "Incremental project",
    }).id;
  });

  afterEach(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("adds new branches, keeps unchanged messages, and defaults search to canonical", () => {
    const first = parseOpenAiExport(
      exportWithNodes({
        "assistant-main": assistantNode("assistant-main", "Canonical answer"),
      }),
    );
    store.importThreads({
      projectId,
      source: first.source,
      inputName: "first.json",
      parserVersion: OPENAI_PARSER_VERSION,
      warnings: first.warnings,
      threads: first.threads,
    });

    const second = parseOpenAiExport(
      exportWithNodes({
        "assistant-main": assistantNode("assistant-main", "Canonical answer"),
        "assistant-alt": assistantNode("assistant-alt", "Alternate retained answer"),
      }),
    );
    const report = store.importThreads({
      projectId,
      source: second.source,
      inputName: "second.json",
      parserVersion: OPENAI_PARSER_VERSION,
      warnings: second.warnings,
      threads: second.threads,
    });

    expect(report.threadsUpdated).toBe(1);
    expect(report.messagesImported).toBe(1);
    expect(report.messagesUnchanged).toBe(2);
    expect(report.conflicts).toBe(0);
    expect(
      store.searchMemory({ query: "alternate retained", projectId }),
    ).toHaveLength(0);
    expect(
      store.searchMemory({
        query: "alternate retained",
        projectId,
        includeAlternates: true,
      }),
    ).toHaveLength(1);
  });

  it("does not overwrite a provider node whose content changed", () => {
    const first = parseOpenAiExport(
      exportWithNodes({
        "assistant-main": assistantNode("assistant-main", "Original answer"),
      }),
    );
    store.importThreads({
      projectId,
      source: first.source,
      inputName: "first.json",
      threads: first.threads,
    });
    const changed = parseOpenAiExport(
      exportWithNodes({
        "assistant-main": assistantNode("assistant-main", "Mutated answer"),
      }),
    );
    const report = store.importThreads({
      projectId,
      source: changed.source,
      inputName: "changed.json",
      threads: changed.threads,
    });

    expect(report.conflicts).toBe(1);
    expect(
      store.searchMemory({ query: "original answer", projectId }),
    ).toHaveLength(1);
    expect(
      store.searchMemory({
        query: "mutated",
        projectId,
        includeAlternates: true,
      }),
    ).toHaveLength(0);
  });

  it("reports a dry run without persisting imported rows", () => {
    const parsed = parseOpenAiExport(
      exportWithNodes({
        "assistant-main": assistantNode("assistant-main", "Dry run only"),
      }),
    );
    const report = store.importThreads({
      projectId,
      source: parsed.source,
      inputName: "dry.json",
      threads: parsed.threads,
      dryRun: true,
    });

    expect(report.dryRun).toBe(true);
    expect(report.messagesImported).toBe(2);
    expect(store.getProjectBrief(projectId).counts.messages).toBe(0);
  });
});
