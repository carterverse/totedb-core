import { describe, expect, it } from "vitest";
import { parseOpenAiExport } from "../src/ingest/openai.js";

function message(id: string, text: string) {
  return {
    id: `message-${id}`,
    author: { role: "assistant" },
    content: { content_type: "text", parts: [text] },
  };
}

describe("OpenAI anomalous graph handling", () => {
  it("reports empty mappings and invalid current nodes with structured codes", () => {
    const parsed = parseOpenAiExport([
      {
        id: "empty",
        title: "Empty",
        current_node: "missing",
        mapping: {},
      },
    ]);

    expect(parsed.warnings.map((warning) => warning.code)).toEqual(
      expect.arrayContaining([
        "openai.empty_mapping",
        "openai.invalid_current_node",
      ]),
    );
    expect(parsed.threads[0]?.canonicalPathSource).toBe("none");
  });

  it("reports a non-empty mapping with no importable message content", () => {
    const parsed = parseOpenAiExport([
      {
        id: "empty-content",
        current_node: "root",
        mapping: {
          root: {
            id: "root",
            parent: null,
            children: [],
            message: null,
          },
        },
      },
    ]);

    expect(
      parsed.warnings.some(
        (warning) => warning.code === "openai.no_importable_messages",
      ),
    ).toBe(true);
  });

  it("reports unsupported structured content without exposing its value", () => {
    const parsed = parseOpenAiExport([
      {
        id: "unsupported",
        current_node: "message",
        mapping: {
          message: {
            id: "message",
            parent: null,
            children: [],
            message: {
              id: "provider-message",
              author: { role: "assistant" },
              content: {
                content_type: "text",
                parts: [
                  "Visible answer",
                  { content_type: "thoughts", private_payload: "not surfaced" },
                ],
              },
            },
          },
        },
      },
    ]);

    const warning = parsed.warnings.find(
      (candidate) => candidate.code === "openai.unsupported_content_type",
    );
    expect(warning?.message).toContain("thoughts");
    expect(warning?.message).not.toContain("not surfaced");
  });

  it("terminates cycles and records the anomaly", () => {
    const parsed = parseOpenAiExport([
      {
        id: "cycle",
        current_node: "a",
        mapping: {
          a: {
            id: "a",
            parent: "b",
            children: ["b"],
            message: message("a", "A"),
          },
          b: {
            id: "b",
            parent: "a",
            children: ["a"],
            message: message("b", "B"),
          },
        },
      },
    ]);

    expect(parsed.threads[0]?.messages).toHaveLength(2);
    expect(parsed.warnings.some((warning) => warning.code === "openai.cycle")).toBe(
      true,
    );
  });

  it("classifies a disconnected missing-parent component as orphaned", () => {
    const parsed = parseOpenAiExport([
      {
        id: "orphan",
        current_node: "main",
        mapping: {
          main: {
            id: "main",
            parent: null,
            children: [],
            message: message("main", "Main"),
          },
          detached: {
            id: "detached",
            parent: "missing",
            children: [],
            message: message("detached", "Detached"),
          },
        },
      },
    ]);

    expect(
      parsed.threads[0]?.messages.find(
        (candidate) => candidate.providerNodeId === "detached",
      )?.pathRole,
    ).toBe("orphan");
    expect(
      parsed.warnings.some(
        (warning) => warning.code === "openai.missing_parent",
      ),
    ).toBe(true);
  });

  it("treats an apparent shared-node rejoin as an inconsistent provider edge", () => {
    const parsed = parseOpenAiExport([
      {
        id: "shared",
        current_node: "shared-node",
        mapping: {
          root: {
            id: "root",
            parent: null,
            children: ["left", "right"],
            message: null,
          },
          left: {
            id: "left",
            parent: "root",
            children: ["shared-node"],
            message: message("left", "Left"),
          },
          right: {
            id: "right",
            parent: "root",
            children: ["shared-node"],
            message: message("right", "Right"),
          },
          "shared-node": {
            id: "shared-node",
            parent: "left",
            children: [],
            message: message("shared-node", "Shared"),
          },
        },
      },
    ]);

    expect(
      parsed.warnings.some(
        (warning) =>
          warning.code === "openai.inconsistent_edge" &&
          warning.providerNodeId === "shared-node",
      ),
    ).toBe(true);
    expect(
      parsed.threads[0]?.messages.find(
        (candidate) => candidate.providerNodeId === "right",
      )?.pathRole,
    ).toBe("alternate");
  });

  it("generates the same fallback conversation ID after export reordering", () => {
    const first = {
      title: "No provider ID",
      create_time: 1_700_000_000,
      mapping: {
        a: {
          id: "a",
          parent: null,
          children: [],
          message: message("a", "A"),
        },
      },
    };
    const other = {
      id: "other",
      title: "Other",
      mapping: {},
    };

    const firstOrder = parseOpenAiExport([first, other]);
    const secondOrder = parseOpenAiExport([other, first]);
    expect(firstOrder.threads[0]?.externalId).toBe(
      secondOrder.threads[1]?.externalId,
    );
  });
});
