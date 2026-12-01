import { describe, expect, it } from "vitest";
import { parseOpenAiExport } from "../src/ingest/openai.js";
import { redactUnknown } from "../src/ingest/redaction.js";

describe("import redaction", () => {
  it("preserves only named URL parameter prefixes when masking inline credentials", () => {
    expect(redactUnknown("header Bearer example-test-value and ?sig=sample").value)
      .toBe("header [REDACTED] and ?sig=[REDACTED]");
  });

  it("does not treat pretokenized media metadata as a credential", () => {
    const redacted = redactUnknown({
      pretokenized_vq: "derived-media-data",
      access_token: "credential-value",
    });

    expect(redacted.value).toEqual({
      pretokenized_vq: "derived-media-data",
      access_token: "[REDACTED]",
    });
    expect(redacted.count).toBe(1);
  });

  it("redacts secret-shaped metadata and scoped raw representations", () => {
    const parsed = parseOpenAiExport([
      {
        id: "redaction",
        current_node: "message",
        mapping: {
          message: {
            id: "message",
            parent: null,
            children: [],
            message: {
              id: "provider-message",
              author: { role: "user" },
              content: { content_type: "text", parts: ["Safe content"] },
              metadata: {
                request_id: "request-1",
                access_token: "must-not-be-allowlisted",
                finish_details: {
                  api_key: "super-secret-value",
                },
              },
            },
          },
        },
      },
    ]);

    expect(parsed.redactions).toBe(1);
    expect(
      JSON.stringify(parsed.threads[0]?.messages[0]?.rawRepresentation),
    ).not.toContain("super-secret-value");
    expect(parsed.threads[0]?.messages[0]?.metadata).not.toHaveProperty(
      "access_token",
    );
  });
});
