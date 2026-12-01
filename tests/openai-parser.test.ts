import { describe, expect, it } from "vitest";
import { parseOpenAiExport } from "../src/ingest/openai.js";
import { parseContentParts } from "../src/ingest/common.js";

describe("parseOpenAiExport", () => {
  it("preserves audio transcription text and marks an empty transcript", () => {
    expect(
      parseContentParts({
        content_type: "audio_transcription",
        text: "Synthetic transcript",
      }),
    ).toEqual([{ type: "text", text: "Synthetic transcript" }]);
    expect(
      parseContentParts({ content_type: "audio_transcription", text: "" }),
    ).toEqual([
      { type: "audio_reference", label: "Audio transcription unavailable" },
    ]);
  });

  it("reconstructs every branch and preserves parent references", () => {
    const parsed = parseOpenAiExport([
      {
        id: "conversation-1",
        title: "Field Guide pricing",
        create_time: 1_700_000_000,
        update_time: 1_700_000_100,
        current_node: "assistant-main",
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
            children: ["assistant-main", "assistant-branch"],
            message: {
              id: "message-user-1",
              author: { role: "user" },
              create_time: 1_700_000_010,
              content: { content_type: "text", parts: ["Set a 15% print margin."] },
              metadata: {},
            },
          },
          "assistant-main": {
            id: "assistant-main",
            parent: "user-1",
            children: [],
            message: {
              id: "message-assistant-main",
              author: { role: "assistant" },
              create_time: 1_700_000_020,
              content: {
                content_type: "text",
                parts: ["The base case now uses 15%."],
              },
              metadata: {},
            },
          },
          "assistant-branch": {
            id: "assistant-branch",
            parent: "user-1",
            children: [],
            message: {
              id: "message-assistant-branch",
              author: { role: "assistant" },
              create_time: 1_700_000_030,
              content: {
                content_type: "text",
                parts: ["Alternative branch retained."],
              },
              metadata: {},
            },
          },
        },
      },
    ]);

    expect(parsed.threads).toHaveLength(1);
    expect(parsed.threads[0]?.messages).toHaveLength(3);
    expect(parsed.threads[0]?.messages.map((message) => message.content)).toEqual(
      [
        "Set a 15% print margin.",
        "The base case now uses 15%.",
        "Alternative branch retained.",
      ],
    );
    expect(parsed.threads[0]?.messages[2]?.parentExternalId).toBe(
      "message-user-1",
    );
    expect(parsed.threads[0]?.messages[1]?.pathRole).toBe("canonical");
    expect(parsed.threads[0]?.messages[2]?.pathRole).toBe("alternate");
  });

  it("accepts a wrapper object and records image placeholders", () => {
    const parsed = parseOpenAiExport({
      conversations: [
        {
          title: "Visual review",
          mapping: {
            image: {
              parent: null,
              children: [],
              message: {
                author: { role: "user" },
                content: {
                  content_type: "multimodal_text",
                  parts: [{ content_type: "image_asset_pointer", asset_pointer: "x" }],
                },
              },
            },
          },
        },
      ],
    });
    expect(parsed.threads[0]?.messages[0]?.content).toBe("[Image attachment]");
  });
});
