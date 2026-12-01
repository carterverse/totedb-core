import type {
  ImportedMessage,
  ImportedThread,
  ImportWarning,
  LifecycleState,
  PathRole,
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

export const OPENAI_PARSER_VERSION = "2.0.0";

interface OpenAiNode {
  id: string;
  parent?: string;
  children: string[];
  message?: Record<string, unknown>;
}

interface BranchClassification {
  branchId: string;
  pathRole: PathRole;
  lifecycleState: LifecycleState;
}

const SAFE_METADATA_KEYS = new Set([
  "model_slug",
  "default_model_slug",
  "finish_details",
  "is_complete",
  "message_type",
  "request_id",
  "command",
  "status",
]);

function safeMetadata(
  raw: unknown,
  redactions: { count: number },
): Record<string, unknown> {
  if (!isRecord(raw)) return {};
  const allowed = Object.fromEntries(
    Object.entries(raw).filter(([key]) => SAFE_METADATA_KEYS.has(key)),
  );
  const redacted = redactUnknown(allowed);
  redactions.count += redacted.count;
  return redacted.value as Record<string, unknown>;
}

function parseNode(id: string, raw: unknown): OpenAiNode {
  if (!isRecord(raw)) return { id, children: [] };
  const parent = typeof raw.parent === "string" ? raw.parent : undefined;
  const message = isRecord(raw.message) ? raw.message : undefined;
  return {
    id,
    children: asArray(raw.children).filter(
      (child): child is string => typeof child === "string",
    ),
    ...(parent ? { parent } : {}),
    ...(message ? { message } : {}),
  };
}

function messageTime(node: OpenAiNode): number {
  const normalized = normalizeTimestamp(node.message?.create_time);
  return normalized ? new Date(normalized).valueOf() : Number.MAX_SAFE_INTEGER;
}

function compareNodes(a: OpenAiNode, b: OpenAiNode): number {
  return messageTime(a) - messageTime(b) || a.id.localeCompare(b.id);
}

function orderNodes(nodes: Map<string, OpenAiNode>): OpenAiNode[] {
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: OpenAiNode[] = [];
  const roots = [...nodes.values()]
    .filter((node) => !node.parent || !nodes.has(node.parent))
    .sort(compareNodes);

  const visit = (node: OpenAiNode): void => {
    if (visited.has(node.id) || visiting.has(node.id)) return;
    visiting.add(node.id);
    ordered.push(node);
    const children = node.children
      .map((id) => nodes.get(id))
      .filter((child): child is OpenAiNode => Boolean(child))
      .sort(compareNodes);
    for (const child of children) visit(child);
    visiting.delete(node.id);
    visited.add(node.id);
  };

  for (const root of roots) visit(root);
  for (const node of [...nodes.values()].sort(compareNodes)) visit(node);
  return ordered;
}

function chooseCanonicalNode(
  rawCurrentNode: unknown,
  nodes: Map<string, OpenAiNode>,
  threadExternalId: string,
  warnings: ImportWarning[],
): {
  nodeId?: string;
  source: ImportedThread["canonicalPathSource"];
} {
  if (typeof rawCurrentNode === "string" && nodes.has(rawCurrentNode)) {
    return { nodeId: rawCurrentNode, source: "provider-current-node" };
  }
  if (rawCurrentNode !== undefined && rawCurrentNode !== null) {
    warnings.push({
      code: "openai.invalid_current_node",
      severity: "warning",
      message: "The exported current_node does not exist in the mapping.",
      threadExternalId,
      providerNodeId: String(rawCurrentNode),
    });
  } else {
    warnings.push({
      code: "openai.missing_current_node",
      severity: "warning",
      message:
        "The export omitted current_node; ToteDB selected the latest deterministic leaf.",
      threadExternalId,
    });
  }

  const leaves = [...nodes.values()]
    .filter(
      (node) =>
        node.message &&
        !node.children.some((childId) => nodes.has(childId)),
    )
    .sort((a, b) => compareNodes(b, a));
  const fallback = leaves[0];
  return fallback
    ? { nodeId: fallback.id, source: "fallback-latest-leaf" }
    : { source: "none" };
}

function canonicalPath(
  currentNodeId: string | undefined,
  nodes: Map<string, OpenAiNode>,
  threadExternalId: string,
  warnings: ImportWarning[],
): Set<string> {
  const path = new Set<string>();
  let nodeId = currentNodeId;
  while (nodeId) {
    if (path.has(nodeId)) {
      warnings.push({
        code: "openai.cycle",
        severity: "error",
        message: "A cycle was found while following the canonical parent path.",
        threadExternalId,
        providerNodeId: nodeId,
      });
      break;
    }
    path.add(nodeId);
    const node = nodes.get(nodeId);
    if (!node?.parent) break;
    if (!nodes.has(node.parent)) {
      warnings.push({
        code: "openai.missing_parent",
        severity: "warning",
        message: `Provider node ${nodeId} references missing parent ${node.parent}.`,
        threadExternalId,
        providerNodeId: nodeId,
      });
      break;
    }
    nodeId = node.parent;
  }
  return path;
}

function classifyNode(
  node: OpenAiNode,
  nodes: Map<string, OpenAiNode>,
  canonical: Set<string>,
  threadExternalId: string,
): BranchClassification {
  if (canonical.has(node.id)) {
    return {
      branchId: stableId("branch", {
        threadExternalId,
        role: "canonical",
      }),
      pathRole: "canonical",
      lifecycleState: "unknown",
    };
  }

  const seen = new Set<string>();
  let cursor: OpenAiNode | undefined = node;
  let branchRootId = node.id;
  let reachesCanonical = false;
  let orphaned = false;
  while (cursor) {
    if (seen.has(cursor.id)) {
      orphaned = true;
      break;
    }
    seen.add(cursor.id);
    if (!cursor.parent) {
      orphaned = true;
      branchRootId = cursor.id;
      break;
    }
    const parent = nodes.get(cursor.parent);
    if (!parent) {
      orphaned = true;
      branchRootId = cursor.id;
      break;
    }
    if (canonical.has(parent.id)) {
      branchRootId = cursor.id;
      reachesCanonical = true;
      break;
    }
    branchRootId = cursor.id;
    cursor = parent;
  }

  const pathRole: PathRole = reachesCanonical
    ? "alternate"
    : orphaned
      ? "orphan"
      : "unknown";
  return {
    branchId: stableId("branch", {
      threadExternalId,
      pathRole,
      branchRootId,
    }),
    pathRole,
    lifecycleState: "unknown",
  };
}

function parentMessageId(
  node: OpenAiNode,
  nodes: Map<string, OpenAiNode>,
): string | undefined {
  if (!node.parent) return undefined;
  const message = nodes.get(node.parent)?.message;
  return message ? asString(message.id, node.parent) : undefined;
}

function parseMessage(
  node: OpenAiNode,
  nodes: Map<string, OpenAiNode>,
  classification: BranchClassification,
  redactions: { count: number },
): ImportedMessage | null {
  const message = node.message;
  if (!message) return null;
  const author = isRecord(message.author) ? message.author : {};
  const role = asString(author.role, "unknown");
  const content = isRecord(message.content) ? message.content : {};
  const rawParts = "parts" in content ? content.parts : content;
  const normalized = parseContentParts(rawParts);
  const redactedParts = redactContentParts(normalized);
  redactions.count += redactedParts.count;
  const contentParts = redactedParts.value;
  const text = contentPartsToText(contentParts).trim();
  if (!text) return null;

  const providerMessageId = asString(message.id) || undefined;
  const externalId = providerMessageId ?? node.id;
  const createdAt = normalizeTimestamp(message.create_time);
  const contentType = asString(content.content_type);
  const resolvedParentMessageId = parentMessageId(node, nodes);
  const metadata = safeMetadata(message.metadata, redactions);
  const rawRepresentation = redactUnknown({
    author: { role },
    create_time: message.create_time ?? null,
    content,
    metadata,
  });
  redactions.count += rawRepresentation.count;

  return {
    externalId,
    ...(resolvedParentMessageId
      ? { parentExternalId: resolvedParentMessageId }
      : {}),
    providerNodeId: node.id,
    ...(node.parent ? { parentProviderNodeId: node.parent } : {}),
    ...(providerMessageId ? { providerMessageId } : {}),
    ...classification,
    role,
    content: text,
    contentParts,
    contentFingerprint: fingerprint({
      role,
      contentParts,
      providerMessageId,
      providerNodeId: node.id,
    }),
    sourceLocator: `mapping.${node.id}.message`,
    rawRepresentation: rawRepresentation.value,
    ...(createdAt ? { createdAt } : {}),
    metadata: {
      ...metadata,
      ...(contentType ? { contentType } : {}),
    },
  };
}

function validateGraph(
  nodes: Map<string, OpenAiNode>,
  threadExternalId: string,
  warnings: ImportWarning[],
): void {
  for (const node of nodes.values()) {
    if (node.parent && !nodes.has(node.parent)) {
      warnings.push({
        code: "openai.missing_parent",
        severity: "warning",
        message: `Provider node ${node.id} references missing parent ${node.parent}.`,
        threadExternalId,
        providerNodeId: node.id,
      });
    }
    for (const childId of node.children) {
      const child = nodes.get(childId);
      if (!child) {
        warnings.push({
          code: "openai.missing_child",
          severity: "warning",
          message: `Provider node ${node.id} references missing child ${childId}.`,
          threadExternalId,
          providerNodeId: node.id,
        });
      } else if (child.parent !== node.id) {
        warnings.push({
          code: "openai.inconsistent_edge",
          severity: "warning",
          message: `Child ${childId} does not point back to parent ${node.id}.`,
          threadExternalId,
          providerNodeId: childId,
        });
      }
    }
  }
}

function parseConversation(
  raw: unknown,
  index: number,
  warnings: ImportWarning[],
  redactions: { count: number },
): ImportedThread | null {
  if (!isRecord(raw)) {
    warnings.push({
      code: "openai.invalid_conversation",
      severity: "error",
      message: `Skipped OpenAI conversation ${index + 1}: not an object.`,
      sourceLocator: `conversations[${index}]`,
    });
    return null;
  }

  const mapping = isRecord(raw.mapping) ? raw.mapping : {};
  const externalId =
    asString(raw.id) ||
    asString(raw.conversation_id) ||
    stableId("openai", {
      title: raw.title,
      createTime: raw.create_time,
      updateTime: raw.update_time,
      nodeIds: Object.keys(mapping).sort(),
    });
  const nodes = new Map<string, OpenAiNode>();
  for (const [id, value] of Object.entries(mapping)) {
    nodes.set(id, parseNode(id, value));
  }
  if (nodes.size === 0) {
    warnings.push({
      code: "openai.empty_mapping",
      severity: "warning",
      message: "Conversation has no mapping nodes.",
      threadExternalId: externalId,
      sourceLocator: `conversations[${index}].mapping`,
    });
  }
  validateGraph(nodes, externalId, warnings);
  const canonicalChoice = chooseCanonicalNode(
    raw.current_node,
    nodes,
    externalId,
    warnings,
  );
  const canonical = canonicalPath(
    canonicalChoice.nodeId,
    nodes,
    externalId,
    warnings,
  );
  const messages = orderNodes(nodes)
    .map((node) =>
      parseMessage(
        node,
        nodes,
        classifyNode(node, nodes, canonical, externalId),
        redactions,
      ),
    )
    .filter((message): message is ImportedMessage => Boolean(message));
  if (nodes.size > 0 && messages.length === 0) {
    warnings.push({
      code: "openai.no_importable_messages",
      severity: "warning",
      message: "Conversation mapping contains no importable message content.",
      threadExternalId: externalId,
      sourceLocator: `conversations[${index}].mapping`,
    });
  }
  const createdAt = normalizeTimestamp(raw.create_time);
  const updatedAt = normalizeTimestamp(raw.update_time);

  return {
    externalId,
    source: "openai",
    title: asString(raw.title, "Untitled OpenAI conversation"),
    messages,
    ...(canonicalChoice.nodeId
      ? { canonicalNodeId: canonicalChoice.nodeId }
      : {}),
    canonicalPathSource: canonicalChoice.source,
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    metadata: {
      isArchived: raw.is_archived ?? false,
      gizmoId: raw.gizmo_id ?? null,
      sourceLocator: `conversations[${index}]`,
    },
  };
}

export function parseOpenAiExport(input: unknown): ParsedExport {
  const warnings: ImportWarning[] = [];
  const redactions = { count: 0 };
  const rawConversations = Array.isArray(input)
    ? input
    : isRecord(input) && Array.isArray(input.conversations)
      ? input.conversations
      : null;

  if (!rawConversations) {
    throw new Error(
      "OpenAI export must be a conversations.json array or an object with a conversations array.",
    );
  }

  const threads = rawConversations
    .map((conversation, index) =>
      parseConversation(conversation, index, warnings, redactions),
    )
    .filter((thread): thread is ImportedThread => Boolean(thread));

  const unsupportedContentTypes = new Map<string, number>();
  for (const thread of threads) {
    for (const message of thread.messages) {
      for (const part of message.contentParts ?? []) {
        if (part.type !== "unknown") continue;
        const contentType = part.contentType ?? "unspecified";
        unsupportedContentTypes.set(
          contentType,
          (unsupportedContentTypes.get(contentType) ?? 0) + 1,
        );
      }
    }
  }
  for (const [contentType, count] of unsupportedContentTypes) {
    warnings.push({
      code: "openai.unsupported_content_type",
      severity: "warning",
      message: `Preserved ${count} unsupported ${contentType} content part(s) only in scoped raw source data.`,
      sourceLocator: "conversations[*].mapping[*].message.content",
    });
  }

  return { source: "openai", threads, warnings, redactions: redactions.count };
}
