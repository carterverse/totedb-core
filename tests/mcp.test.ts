import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../src/db/store.js";
import { createMcpServer } from "../src/mcp/server.js";

describe("ToteDB MCP", () => {
  let directory: string;
  let store: MemoryStore;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "totedb-mcp-test-"));
    store = new MemoryStore(join(directory, "memory.db"));
  });

  afterEach(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("advertises tools and carries a handoff across clients", async () => {
    const server = createMcpServer(store);
    const client = new Client({
      name: "totedb-test",
      version: "1.0.0",
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain("save_handoff");

    const created = await client.callTool({
      name: "create_project",
      arguments: {
        workspace_name: "Field Guide",
        name: "Platform Audit",
        summary: "Deep UI and product audit.",
        tags: ["ui", "product"],
      },
    });
    const project = (
      created.structuredContent as {
        project: { id: string };
      }
    ).project;

    await client.callTool({
      name: "save_handoff",
      arguments: {
        project_id: project.id,
        title: "Audit handoff",
        completed: ["Reviewed map and print layouts"],
        current_state: "Print proof remains to be inspected.",
        next_steps: ["Open the sample map"],
        blockers: [],
        relevant_files: [],
      },
    });

    const brief = await client.callTool({
      name: "get_project_brief",
      arguments: { project_id: project.id },
    });
    expect(JSON.stringify(brief.structuredContent)).toContain(
      "Print proof remains to be inspected.",
    );

    await client.close();
    await server.close();
  });
});
