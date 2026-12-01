import { describe, expect, it } from "vitest";
import { parseClaudeProjectAssignment } from "../src/ingest/claude-assignment.js";

describe("Claude guided project assignment", () => {
  it("requires assignments to be explicitly user-supplied", () => {
    const parsed = parseClaudeProjectAssignment({
      version: 1,
      provider: "claude",
      projects: [
        {
          projectKey: "field-guide",
          name: "Field Guide",
          conversationIds: ["conversation-1"],
          assignmentSource: "user-supplied",
        },
      ],
    });
    expect(parsed.projects[0]?.assignmentSource).toBe("user-supplied");
  });

  it("rejects one conversation assigned to two projects", () => {
    expect(() =>
      parseClaudeProjectAssignment({
        version: 1,
        provider: "claude",
        projects: [
          {
            projectKey: "one",
            name: "One",
            conversationIds: ["duplicate"],
            assignmentSource: "user-supplied",
          },
          {
            projectKey: "two",
            name: "Two",
            conversationIds: ["duplicate"],
            assignmentSource: "user-supplied",
          },
        ],
      }),
    ).toThrow(/assigned to both/);
  });
});
