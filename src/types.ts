export type MemoryKind =
  | "decision"
  | "insight"
  | "constraint"
  | "todo"
  | "status"
  | "handoff";

export type PathRole = "canonical" | "alternate" | "orphan" | "unknown";
export type LifecycleState =
  | "active"
  | "superseded"
  | "abandoned"
  | "unknown";

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "markdown"; text: string }
  | { type: "code"; text: string; language?: string }
  | { type: "tool_call"; name?: string; value: unknown }
  | { type: "tool_result"; name?: string; value: unknown }
  | { type: "citation"; label: string; reference?: string }
  | {
      type: "image_reference" | "audio_reference" | "file_reference";
      label: string;
      reference?: string;
    }
  | { type: "file_content"; name?: string; text: string }
  | { type: "image_metadata" | "audio_metadata"; value: unknown }
  | { type: "artifact"; name: string; reference?: string; value?: unknown }
  | { type: "execution_output"; text: string }
  | { type: "structured_data"; value: unknown }
  | { type: "unknown"; contentType?: string; description: string };

export interface ImportWarning {
  code: string;
  severity: "info" | "warning" | "error";
  message: string;
  threadExternalId?: string;
  providerNodeId?: string;
  sourceLocator?: string;
}

export interface Project {
  id: string;
  workspaceId: string;
  workspaceName: string;
  name: string;
  slug: string;
  summary: string;
  instructions: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ImportedMessage {
  externalId: string;
  parentExternalId?: string;
  providerNodeId?: string;
  parentProviderNodeId?: string;
  providerMessageId?: string;
  branchId?: string;
  pathRole?: PathRole;
  lifecycleState?: LifecycleState;
  role: string;
  content: string;
  contentParts?: ContentPart[];
  contentFingerprint?: string;
  sourceLocator?: string;
  rawRepresentation?: unknown;
  createdAt?: string;
  metadata?: Record<string, unknown>;
}

export interface ImportedThread {
  externalId: string;
  source: "openai" | "claude" | "generic";
  title: string;
  createdAt?: string;
  updatedAt?: string;
  messages: ImportedMessage[];
  canonicalNodeId?: string;
  canonicalPathSource?: "provider-current-node" | "fallback-latest-leaf" | "none";
  metadata?: Record<string, unknown>;
}

export interface ImportReport {
  runId: string;
  source: ImportedThread["source"];
  projectId: string;
  inputName: string;
  inputFingerprint?: string;
  parserVersion: string;
  dryRun: boolean;
  threadsSeen: number;
  threadsImported: number;
  threadsUpdated: number;
  threadsSkipped: number;
  messagesImported: number;
  messagesUpdated: number;
  messagesUnchanged: number;
  conflicts: number;
  emptyMessagesSkipped: number;
  warnings: number;
  redactions: number;
  rawPayloadPreservation: "scoped" | "none";
  contentTypeCounts: Record<string, number>;
  branchCounts: Record<PathRole, number>;
  attachmentReferences: number;
  artifactContentsPreserved: number;
  unsupportedItems: number;
  degradedItems: number;
  orphanedItems: number;
  fidelityStatus: "success" | "partial-success" | "failure";
  startedAt: string;
  completedAt?: string;
}

export interface SearchResult {
  chunkId: number;
  projectId: string;
  projectName: string;
  threadId: string | null;
  threadTitle: string | null;
  memoryEntryId: string | null;
  memoryKind: MemoryKind | null;
  messageRole: string | null;
  source: ImportedThread["source"] | null;
  providerNodeId: string | null;
  contentPartId: string | null;
  branchId: string | null;
  pathRole: PathRole | null;
  sourceLocator: string | null;
  createdAt: string;
  content: string;
  snippet: string;
  rank: number;
}

export interface ProjectBrief {
  project: Project;
  memory: Array<{
    id: string;
    kind: MemoryKind;
    title: string;
    content: string;
    createdAt: string;
    createdBy: string;
  }>;
  recentMessages: Array<{
    threadId: string;
    threadTitle: string;
    role: string;
    content: string;
    createdAt: string | null;
  }>;
  counts: {
    threads: number;
    messages: number;
    memoryEntries: number;
  };
}
