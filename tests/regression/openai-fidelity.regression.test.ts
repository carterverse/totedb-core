import { describe, expect, it } from "vitest";
import { parseOpenAiExport } from "../../src/ingest/openai.js";
import type { ImportedMessage } from "../../src/types.js";

type FidelityMessage = ImportedMessage & {
  pathRole?: "canonical" | "alternate" | "orphan" | "unknown";
  providerNodeId?: string;
  parentProviderNodeId?: string;
};

function branchingConversation() {
  return {
    id: "conversation-fidelity",
    title: "Branch fidelity",
    current_node: "assistant-canonical",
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
        children: ["assistant-alternate", "assistant-canonical"],
        message: {
          id: "message-user-1",
          author: { role: "user" },
          create_time: 1_700_000_010,
          content: { content_type: "text", parts: ["Choose a direction."] },
        },
      },
      "assistant-alternate": {
        id: "assistant-alternate",
        parent: "user-1",
        children: [],
        message: {
          id: "message-assistant-alternate",
          author: { role: "assistant" },
          create_time: 1_700_000_020,
          content: { content_type: "text", parts: ["Discarded direction."] },
        },
      },
      "assistant-canonical": {
        id: "assistant-canonical",
        parent: "user-1",
        children: [],
        message: {
          id: "message-assistant-canonical",
          author: { role: "assistant" },
          create_time: 1_700_000_030,
          content: { content_type: "text", parts: ["Chosen direction."] },
        },
      },
    },
  };
}

describe("OpenAI graph fidelity regressions", () => {
  it("keeps provider-node parent references separate from message identifiers", () => {
    const parsed = parseOpenAiExport([branchingConversation()]);
    const messages = parsed.threads[0]!.messages as FidelityMessage[];
    const user = messages.find((message) => message.externalId === "message-user-1");
    const child = messages.find(
      (message) => message.externalId === "message-assistant-canonical",
    );

    expect(child?.providerNodeId).toBe("assistant-canonical");
    expect(child?.parentProviderNodeId).toBe("user-1");
    expect(child?.parentExternalId).toBe(user?.externalId);
  });

  it("distinguishes the current canonical path from retained alternate branches", () => {
    const parsed = parseOpenAiExport([branchingConversation()]);
    const messages = parsed.threads[0]!.messages as FidelityMessage[];
    const canonical = messages.find(
      (message) => message.externalId === "message-assistant-canonical",
    );
    const alternate = messages.find(
      (message) => message.externalId === "message-assistant-alternate",
    );

    expect(canonical?.pathRole).toBe("canonical");
    expect(alternate?.pathRole).toBe("alternate");
  });
});
