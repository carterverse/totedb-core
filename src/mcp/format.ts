import type { ProjectBrief, SearchResult } from "../types.js";

function truncate(value: string, max = 2_000): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

export function formatBrief(brief: ProjectBrief): string {
  const lines = [
    `# ${brief.project.name}`,
    "",
    `Workspace: ${brief.project.workspaceName}`,
    `Project ID: ${brief.project.id}`,
    `History: ${brief.counts.threads} threads, ${brief.counts.messages} messages, ${brief.counts.memoryEntries} saved memory entries`,
  ];
  if (brief.project.summary) {
    lines.push("", "## Summary", "", brief.project.summary);
  }
  if (brief.project.instructions) {
    lines.push("", "## Working instructions", "", brief.project.instructions);
  }
  if (brief.project.tags.length) {
    lines.push("", `Tags: ${brief.project.tags.join(", ")}`);
  }
  if (brief.memory.length) {
    lines.push("", "## Saved project memory", "");
    for (const entry of brief.memory) {
      lines.push(
        `### ${entry.kind}: ${entry.title}`,
        "",
        truncate(entry.content),
        "",
        `Saved ${entry.createdAt} by ${entry.createdBy}`,
        "",
      );
    }
  }
  if (brief.recentMessages.length) {
    lines.push("", "## Recent conversation context", "");
    for (const message of brief.recentMessages) {
      lines.push(
        `### ${message.threadTitle} — ${message.role}`,
        "",
        truncate(message.content),
        "",
      );
    }
  }
  return lines.join("\n").trim();
}

export function formatSearchResults(results: SearchResult[]): string {
  if (!results.length) return "No matching project memory was found.";
  return results
    .map((result, index) => {
      const source = result.memoryEntryId
        ? `saved ${result.memoryKind ?? "memory"}`
        : `${result.threadTitle ?? "conversation"} (${result.messageRole ?? "message"})`;
      const metadata = [
        `## ${index + 1}. ${result.projectName}`,
        `Source: ${source}`,
        `Project ID: ${result.projectId}`,
        result.source ? `Provider: ${result.source}` : "",
        result.pathRole ? `Path role: ${result.pathRole}` : "",
        result.providerNodeId
          ? `Provider node: ${result.providerNodeId}`
          : "",
        result.contentPartId
          ? `Content part: ${result.contentPartId}`
          : "",
        result.sourceLocator
          ? `Source locator: ${result.sourceLocator}`
          : "",
      ].filter((line) => line !== "");
      return [...metadata, "", truncate(result.content, 3_500)].join("\n");
    })
    .join("\n\n");
}
