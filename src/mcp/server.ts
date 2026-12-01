import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { MemoryStore } from "../db/store.js";
import { formatBrief, formatSearchResults } from "./format.js";

const memoryKinds = [
  "decision",
  "insight",
  "constraint",
  "todo",
  "status",
  "handoff",
] as const;

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
} as const;

const appendOnlyAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
} as const;

export function createMcpServer(store: MemoryStore): McpServer {
  const server = new McpServer(
    {
      name: "totedb",
      version: "0.2.0-alpha.2",
    },
    {
      instructions:
        "Use get_project_brief before resuming a known project. Use search_memory for specific prior facts or decisions. Writes are append-only: save durable decisions, constraints, status, and handoffs with save_memory or save_handoff; never treat chat recall as authoritative when project memory is available.",
    },
  );

  server.registerTool(
    "list_projects",
    {
      title: "List project memories",
      description:
        "Find available project memories before loading or searching one. Returns stable project IDs.",
      inputSchema: {
        query: z.string().trim().max(200).optional(),
        limit: z.number().int().min(1).max(200).default(50),
      },
      annotations: readOnlyAnnotations,
    },
    async ({ query, limit }) => {
      const projects = store.listProjects(query, limit);
      return {
        structuredContent: { projects },
        content: [
          {
            type: "text",
            text: projects.length
              ? projects
                  .map(
                    (project) =>
                      `${project.name} (${project.id}) — ${project.summary || "No summary"}`,
                  )
                  .join("\n")
              : "No projects found.",
          },
        ],
      };
    },
  );

  server.registerTool(
    "get_project_brief",
    {
      title: "Load project brief",
      description:
        "Load a bounded resume packet with project instructions, durable memory, counts, and recent context.",
      inputSchema: {
        project_id: z.string().trim().min(1),
        memory_limit: z.number().int().min(1).max(100).default(20),
        recent_message_limit: z.number().int().min(1).max(100).default(12),
      },
      annotations: readOnlyAnnotations,
    },
    async ({ project_id, memory_limit, recent_message_limit }) => {
      const brief = store.getProjectBrief(project_id, {
        memoryLimit: memory_limit,
        recentMessageLimit: recent_message_limit,
      });
      return {
        structuredContent: { brief },
        content: [{ type: "text", text: formatBrief(brief) }],
      };
    },
  );

  server.registerTool(
    "search_memory",
    {
      title: "Search project history",
      description:
        "Search conversation chunks and saved memory. Scope to a project when its ID is known.",
      inputSchema: {
        query: z.string().trim().min(2).max(1_000),
        project_id: z.string().trim().min(1).optional(),
        limit: z.number().int().min(1).max(50).default(8),
        include_alternates: z.boolean().default(false),
        provider: z.enum(["openai", "claude", "generic"]).optional(),
        role: z.string().trim().min(1).max(80).optional(),
      },
      annotations: readOnlyAnnotations,
    },
    async ({ query, project_id, limit, include_alternates, provider, role }) => {
      const results = store.searchMemory({
        query,
        limit,
        includeAlternates: include_alternates,
        ...(project_id ? { projectId: project_id } : {}),
        ...(provider ? { source: provider } : {}),
        ...(role ? { role } : {}),
      });
      return {
        structuredContent: { results },
        content: [{ type: "text", text: formatSearchResults(results) }],
      };
    },
  );

  server.registerTool(
    "create_project",
    {
      title: "Create project memory",
      description:
        "Create a new project container. This adds a project but does not modify imported source conversations.",
      inputSchema: {
        workspace_name: z.string().trim().min(1).max(120),
        name: z.string().trim().min(1).max(160),
        summary: z.string().trim().max(4_000).optional(),
        instructions: z.string().trim().max(8_000).optional(),
        tags: z.array(z.string().trim().min(1).max(80)).max(30).default([]),
      },
      annotations: appendOnlyAnnotations,
    },
    async ({ workspace_name, name, summary, instructions, tags }) => {
      const project = store.createProject({
        workspaceName: workspace_name,
        name,
        tags,
        ...(summary ? { summary } : {}),
        ...(instructions ? { instructions } : {}),
      });
      return {
        structuredContent: { project },
        content: [
          {
            type: "text",
            text: `Created ${project.name} with project ID ${project.id}.`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "save_memory",
    {
      title: "Save durable project memory",
      description:
        "Append one durable decision, insight, constraint, task, status update, or handoff to a project. This never edits or deletes source history.",
      inputSchema: {
        project_id: z.string().trim().min(1),
        kind: z.enum(memoryKinds),
        title: z.string().trim().min(1).max(240),
        content: z.string().trim().min(1).max(20_000),
        source_thread_id: z.string().trim().min(1).optional(),
        supersedes_memory_id: z.string().trim().min(1).optional(),
      },
      annotations: appendOnlyAnnotations,
    },
    async ({
      project_id,
      kind,
      title,
      content,
      source_thread_id,
      supersedes_memory_id,
    }) => {
      const saved = store.saveMemory({
        projectId: project_id,
        kind,
        title,
        content,
        ...(source_thread_id ? { sourceThreadId: source_thread_id } : {}),
        ...(supersedes_memory_id
          ? { supersedesMemoryId: supersedes_memory_id }
          : {}),
      });
      return {
        structuredContent: { memory: { ...saved, kind, title } },
        content: [
          {
            type: "text",
            text: `Saved ${kind} "${title}" as append-only memory ${saved.id}.`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "save_handoff",
    {
      title: "Save cross-client handoff",
      description:
        "Append a structured handoff so another AI client can resume the project with completed work, current state, next steps, and blockers.",
      inputSchema: {
        project_id: z.string().trim().min(1),
        title: z.string().trim().min(1).max(240).default("Project handoff"),
        completed: z.array(z.string().trim().min(1).max(2_000)).max(50),
        current_state: z.string().trim().min(1).max(8_000),
        next_steps: z.array(z.string().trim().min(1).max(2_000)).max(50),
        blockers: z.array(z.string().trim().min(1).max(2_000)).max(50).default([]),
        relevant_files: z
          .array(z.string().trim().min(1).max(1_000))
          .max(100)
          .default([]),
      },
      annotations: appendOnlyAnnotations,
    },
    async ({
      project_id,
      title,
      completed,
      current_state,
      next_steps,
      blockers,
      relevant_files,
    }) => {
      const sections = [
        "Completed:",
        ...(completed.length ? completed.map((item) => `- ${item}`) : ["- None"]),
        "",
        "Current state:",
        current_state,
        "",
        "Next steps:",
        ...(next_steps.length
          ? next_steps.map((item) => `- ${item}`)
          : ["- None"]),
        "",
        "Blockers:",
        ...(blockers.length ? blockers.map((item) => `- ${item}`) : ["- None"]),
        "",
        "Relevant files:",
        ...(relevant_files.length
          ? relevant_files.map((item) => `- ${item}`)
          : ["- None"]),
      ];
      const saved = store.saveMemory({
        projectId: project_id,
        kind: "handoff",
        title,
        content: sections.join("\n"),
      });
      return {
        structuredContent: { handoff: { ...saved, title } },
        content: [
          {
            type: "text",
            text: `Saved handoff "${title}" as ${saved.id}.`,
          },
        ],
      };
    },
  );

  const briefTemplate = new ResourceTemplate(
    "totedb://projects/{projectId}/brief",
    {
      list: async () => ({
        resources: store.listProjects(undefined, 200).map((project) => ({
          name: `${project.name} brief`,
          uri: `totedb://projects/${project.id}/brief`,
          description: project.summary || `Resume brief for ${project.name}`,
          mimeType: "text/markdown",
        })),
      }),
      complete: {
        projectId: (value) =>
          store
            .listProjects(value, 20)
            .map((project) => project.id),
      },
    },
  );
  server.registerResource(
    "project-brief",
    briefTemplate,
    {
      title: "Project resume brief",
      description:
        "A bounded, read-only project resume packet for cross-client context.",
      mimeType: "text/markdown",
    },
    async (uri, variables) => {
      const projectId = String(variables.projectId);
      const brief = store.getProjectBrief(projectId);
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: "text/markdown",
            text: formatBrief(brief),
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "resume_project",
    {
      title: "Resume a project",
      description:
        "Load a project resume packet and direct the assistant to continue from authoritative saved context.",
      argsSchema: {
        project_id: z.string().trim().min(1),
        goal: z.string().trim().max(2_000).optional(),
      },
    },
    async ({ project_id, goal }) => {
      const brief = store.getProjectBrief(project_id);
      return {
        description: `Resume ${brief.project.name}`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                "Resume this project using the following project memory as the authoritative handoff.",
                goal ? `Current goal: ${goal}` : "",
                "",
                formatBrief(brief),
                "",
                "Identify any conflicts or stale assumptions before continuing. Search project memory for details instead of guessing.",
              ]
                .filter(Boolean)
                .join("\n"),
            },
          },
        ],
      };
    },
  );

  return server;
}
