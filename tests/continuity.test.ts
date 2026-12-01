import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "../src/db/store.js";

describe("cross-client continuity", () => {
  it("lets a second store resume an append-only handoff from the same database", () => {
    const directory = mkdtempSync(join(tmpdir(), "totedb-continuity-"));
    const dbPath = join(directory, "totedb.sqlite");
    try {
      const clientA = new MemoryStore(dbPath);
      const project = clientA.createProject({
        workspaceName: "Dogfood",
        name: "Client handoff",
      });
      clientA.saveMemory({
        projectId: project.id,
        kind: "handoff",
        title: "Move from client A to client B",
        content:
          "Completed parser audit. Next: validate a sanitized real export.",
        createdBy: "client-a",
      });
      clientA.close();

      const clientB = new MemoryStore(dbPath);
      const brief = clientB.getProjectBrief(project.id);
      expect(brief.memory[0]?.title).toBe(
        "Move from client A to client B",
      );
      expect(brief.memory[0]?.content).toContain(
        "validate a sanitized real export",
      );
      clientB.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
