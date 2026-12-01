import { describe, expect, it } from "vitest";
import { parseClaudeExport } from "../src/ingest/claude.js";

describe("Claude export parsing", () => {
  it("distinguishes available file content from an unavailable reference", () => {
    const parsed = parseClaudeExport([
      {
        uuid: "claude-thread",
        name: "Attachments",
        chat_messages: [
          {
            uuid: "message-1",
            sender: "human",
            content: [{ type: "text", text: "Review these files." }],
            attachments: [
              {
                id: "available",
                file_name: "available.md",
                extracted_content: "# Preserved",
              },
              {
                id: "reference-only",
                file_name: "missing.pdf",
              },
            ],
          },
        ],
      },
    ]);
    const parts = parsed.threads[0]?.messages[0]?.contentParts ?? [];

    expect(parts).toContainEqual({
      type: "file_content",
      name: "available.md",
      text: "# Preserved",
    });
    expect(parts).toContainEqual({
      type: "file_reference",
      label: "missing.pdf",
      reference: "reference-only",
    });
    expect(parsed.threads[0]?.messages[0]?.pathRole).toBe("canonical");
  });

  it("uses a deterministic fallback message identity", () => {
    const message = {
      sender: "assistant",
      created_at: "2026-07-01T10:00:00Z",
      content: "Stable",
    };
    const first = parseClaudeExport([
      { uuid: "thread", chat_messages: [message] },
    ]);
    const second = parseClaudeExport([
      { uuid: "thread", chat_messages: [message] },
    ]);
    expect(first.threads[0]?.messages[0]?.externalId).toBe(
      second.threads[0]?.messages[0]?.externalId,
    );
  });
});
