import type {
  ImportedMessage,
  ImportedThread,
  ImportWarning,
} from "../types.js";
import {
  asArray,
  asString,
  contentPartsToText,
  fingerprint,
  isRecord,
  normalizeTimestamp,
  parseContentParts,
  stableId,
  type ParsedExport,
} from "./common.js";
import {
  redactContentParts,
  redactUnknown,
} from "./redaction.js";

export const CLAUDE_PARSER_VERSION = "2.0.0";

function parseClaudeMessage(
  raw: unknown,
  threadExternalId: string,
  index: number,
  parent: ImportedMessage | undefined,
  redactions: { count: number },
): ImportedMessage | null {
  if (!isRecord(raw)) return null;
  const rawContent = raw.content ?? raw.text ?? raw.message;
  const contentParts = parseContentParts(rawContent);
  for (const attachment of asArray(raw.attachments)) {
    if (!isRecord(attachment)) continue;
    const name =
      asString(attachment.file_name) ||
      asString(attachment.name) ||
      "File attachment";
    const reference =
      asString(attachment.file_uuid) ||
      asString(attachment.id) ||
      asString(attachment.url) ||
      undefined;
    const availableContent =
      asString(attachment.extracted_content) ||
      asString(attachment.content) ||
      asString(attachment.text);
    if (availableContent) {
      contentParts.push({
        type: "file_content",
        name,
        text: availableContent,
      });
    } else {
      contentParts.push({
        type: "file_reference",
        label: name,
        ...(reference ? { reference } : {}),
      });
    }
  }
  const redactedParts = redactContentParts(contentParts);
  redactions.count += redactedParts.count;
  const normalizedParts = redactedParts.value;
  const content = contentPartsToText(normalizedParts).trim();
  if (!content) return null;

  const role =
    asString(raw.sender) ||
    asString(raw.role) ||
    asString(isRecord(raw.author) ? raw.author.role : undefined, "unknown");
  const normalizedRole = role === "human" ? "user" : role;
  const createdAt =
    normalizeTimestamp(raw.created_at) ||
    normalizeTimestamp(raw.createdAt) ||
    normalizeTimestamp(raw.timestamp);
  const providerMessageId = asString(raw.uuid) || asString(raw.id) || undefined;
  const externalId =
    providerMessageId ??
    stableId("claude-message", {
      threadExternalId,
      role: normalizedRole,
      contentParts: normalizedParts,
      createdAt,
    });
  const providerNodeId = externalId;
  const branchId = stableId("branch", {
    threadExternalId,
    role: "canonical",
  });
  const rawRepresentation = redactUnknown({
    role: normalizedRole,
    created_at: raw.created_at ?? raw.createdAt ?? raw.timestamp ?? null,
    content: rawContent,
    attachments: raw.attachments ?? [],
  });
  redactions.count += rawRepresentation.count;

  return {
    externalId,
    ...(parent ? { parentExternalId: parent.externalId } : {}),
    providerNodeId,
    ...(parent?.providerNodeId
      ? { parentProviderNodeId: parent.providerNodeId }
      : {}),
    ...(providerMessageId ? { providerMessageId } : {}),
    branchId,
    pathRole: "canonical",
    lifecycleState: "unknown",
    role: normalizedRole,
    content,
    contentParts: normalizedParts,
    contentFingerprint: fingerprint({
      role: normalizedRole,
      contentParts,
      providerMessageId,
    }),
    sourceLocator: `messages[${index}]`,
    rawRepresentation: rawRepresentation.value,
    ...(createdAt ? { createdAt } : {}),
    metadata: {
      attachments: asArray(raw.attachments).length,
    },
  };
}

function parseConversation(
  raw: unknown,
  index: number,
  warnings: ImportWarning[],
  redactions: { count: number },
): ImportedThread | null {
  if (!isRecord(raw)) {
    warnings.push({
      code: "claude.invalid_conversation",
      severity: "error",
      message: `Skipped Claude conversation ${index + 1}: not an object.`,
      sourceLocator: `conversations[${index}]`,
    });
    return null;
  }
  const rawMessages =
    asArray(raw.chat_messages).length > 0
      ? asArray(raw.chat_messages)
      : asArray(raw.messages);
  const externalId =
    asString(raw.uuid) ||
    asString(raw.id) ||
    stableId("claude", {
      name: raw.name ?? raw.title,
      createdAt: raw.created_at ?? raw.createdAt,
      updatedAt: raw.updated_at ?? raw.updatedAt,
      messageCount: rawMessages.length,
      messageIds: rawMessages
        .map((message) =>
          isRecord(message)
            ? asString(message.uuid) || asString(message.id)
            : "",
        )
        .filter(Boolean)
        .sort(),
    });
  const messages: ImportedMessage[] = [];
  for (const [messageIndex, message] of rawMessages.entries()) {
    const parsed = parseClaudeMessage(
      message,
      externalId,
      messageIndex,
      messages.at(-1),
      redactions,
    );
    if (parsed) messages.push(parsed);
  }
  const createdAt =
    normalizeTimestamp(raw.created_at) || normalizeTimestamp(raw.createdAt);
  const updatedAt =
    normalizeTimestamp(raw.updated_at) || normalizeTimestamp(raw.updatedAt);
  const canonicalNodeId = messages.at(-1)?.providerNodeId;

  return {
    externalId,
    source: "claude",
    title:
      asString(raw.name) ||
      asString(raw.title) ||
      "Untitled Claude conversation",
    messages,
    ...(canonicalNodeId ? { canonicalNodeId } : {}),
    canonicalPathSource: canonicalNodeId ? "fallback-latest-leaf" : "none",
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    metadata: { sourceLocator: `conversations[${index}]` },
  };
}

export function parseClaudeExport(input: unknown): ParsedExport {
  const warnings: ImportWarning[] = [];
  const redactions = { count: 0 };
  const rawConversations = Array.isArray(input)
    ? input
    : isRecord(input) && Array.isArray(input.conversations)
      ? input.conversations
      : null;
  if (!rawConversations) {
    throw new Error(
      "Claude export must be a conversations.json array or an object with a conversations array.",
    );
  }

  const threads = rawConversations
    .map((conversation, index) =>
      parseConversation(conversation, index, warnings, redactions),
    )
    .filter((thread): thread is ImportedThread => Boolean(thread));

  return { source: "claude", threads, warnings, redactions: redactions.count };
}
