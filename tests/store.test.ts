import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../src/db/store.js";

describe("MemoryStore", () => {
  let directory: string;
  let store: MemoryStore;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "totedb-test-"));
    store = new MemoryStore(join(directory, "memory.db"));
  });

  afterEach(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("imports idempotently, searches history, and builds a bounded brief", () => {
    const project = store.createProject({
      workspaceName: "Field Guide",
      name: "Pocket Map",
      summary: "A pocket map for rail visitors.",
      instructions: "Use verified product evidence.",
      tags: ["map", "print"],
    });

    const first = store.importThreads({
      projectId: project.id,
      source: "openai",
      inputName: "conversations.json",
      threads: [
        {
          externalId: "thread-1",
          source: "openai",
          title: "Layout assumptions",
          messages: [
            {
              externalId: "message-1",
              role: "user",
              content: "The platform print margin begins at fifteen percent.",
              createdAt: "2026-07-01T10:00:00.000Z",
            },
            {
              externalId: "message-2",
              parentExternalId: "message-1",
              role: "assistant",
              content: "Confirmed the 15% print margin for the base case.",
              createdAt: "2026-07-01T10:01:00.000Z",
            },
          ],
        },
      ],
    });
    expect(first.threadsImported).toBe(1);
    expect(first.messagesImported).toBe(2);

    const duplicate = store.importThreads({
      projectId: project.id,
      source: "openai",
      inputName: "conversations.json",
      threads: [
        {
          externalId: "thread-1",
          source: "openai",
          title: "Layout assumptions",
          messages: [],
        },
      ],
    });
    expect(duplicate.threadsSkipped).toBe(1);

    const results = store.searchMemory({
      query: "print margin",
      projectId: project.id,
    });
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]?.projectName).toBe("Pocket Map");

    const originalMemory = store.saveMemory({
      projectId: project.id,
      kind: "decision",
      title: "Use base print margin",
      content: "Start at 15% and expand toward 20% in later years.",
      createdBy: "test",
    });
    store.saveMemory({
      projectId: project.id,
      kind: "decision",
      title: "Use revised print margin",
      content: "Start at 16%; the prior decision remains preserved.",
      createdBy: "test",
      supersedesMemoryId: originalMemory.id,
    });
    const brief = store.getProjectBrief(project.id);
    expect(brief.counts).toEqual({
      threads: 1,
      messages: 2,
      memoryEntries: 2,
    });
    expect(brief.memory[0]?.kind).toBe("decision");
    expect(brief.memory).toHaveLength(1);
    expect(brief.memory[0]?.title).toBe("Use revised print margin");
    expect(brief.project.instructions).toBe("Use verified product evidence.");
  });
});
