import { createHash } from "node:crypto";
import type {
  ContentPart,
  ImportedThread,
  ImportWarning,
} from "../types.js";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function stableId(prefix: string, value: unknown): string {
  return `${prefix}-${createHash("sha256")
    .update(canonicalJson(value))
    .digest("hex")
    .slice(0, 20)}`;
}

export function fingerprint(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function normalizeTimestamp(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    const milliseconds = value < 10_000_000_000 ? value * 1_000 : value;
    const date = new Date(milliseconds);
    return Number.isNaN(date.valueOf()) ? undefined : date.toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const date = new Date(value);
    return Number.isNaN(date.valueOf()) ? undefined : date.toISOString();
  }
  return undefined;
}

export function unknownContentToText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value
      .map(unknownContentToText)
      .filter(Boolean)
      .join("\n");
  }
  if (!isRecord(value)) return "";

  for (const key of ["text", "content", "value", "caption"]) {
    const candidate = value[key];
    if (
      typeof candidate === "string" ||
      Array.isArray(candidate) ||
      isRecord(candidate)
    ) {
      const text = unknownContentToText(candidate);
      if (text) return text;
    }
  }

  if (
    "asset_pointer" in value ||
    "image_url" in value ||
    value.content_type === "image_asset_pointer"
  ) {
    return "[Image attachment]";
  }
  if ("audio_asset_pointer" in value || value.content_type === "audio") {
    return "[Audio attachment]";
  }
  return "";
}

export function parseContentParts(value: unknown): ContentPart[] {
  if (Array.isArray(value)) {
    return value.flatMap(parseContentParts);
  }
  if (typeof value === "string") {
    return value ? [{ type: "text", text: value }] : [];
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return [{ type: "text", text: String(value) }];
  }
  if (!isRecord(value)) return [];

  const contentType = asString(value.content_type) || asString(value.type);
  if (contentType === "code") {
    return [
      {
        type: "code",
        text: asString(value.text) || asString(value.content),
        ...(asString(value.language)
          ? { language: asString(value.language) }
          : {}),
      },
    ];
  }
  if (contentType === "markdown") {
    return [
      {
        type: "markdown",
        text: asString(value.text) || asString(value.content),
      },
    ];
  }
  if (contentType === "audio_transcription") {
    const text = asString(value.text) || asString(value.transcript);
    return text
      ? [{ type: "text", text }]
      : [{ type: "audio_reference", label: "Audio transcription unavailable" }];
  }
  if (["tool_call", "tool_use"].includes(contentType)) {
    return [
      {
        type: "tool_call",
        ...(asString(value.name) ? { name: asString(value.name) } : {}),
        value: value.input ?? value.arguments ?? value,
      },
    ];
  }
  if (["tool_result", "tool_output"].includes(contentType)) {
    return [
      {
        type: "tool_result",
        ...(asString(value.name) ? { name: asString(value.name) } : {}),
        value: value.content ?? value.output ?? value,
      },
    ];
  }
  if (contentType === "citation") {
    const reference =
      asString(value.url) || asString(value.reference) || undefined;
    return [
      {
        type: "citation",
        label: asString(value.title, "Citation"),
        ...(reference ? { reference } : {}),
      },
    ];
  }
  if (
    "asset_pointer" in value ||
    "image_url" in value ||
    contentType === "image_asset_pointer" ||
    contentType === "image"
  ) {
    const reference =
      asString(value.asset_pointer) || asString(value.image_url) || undefined;
    return [
      {
        type: "image_reference",
        label: "Image attachment",
        ...(reference ? { reference } : {}),
      },
    ];
  }
  if ("audio_asset_pointer" in value || contentType === "audio") {
    const reference = asString(value.audio_asset_pointer) || undefined;
    return [
      {
        type: "audio_reference",
        label: "Audio attachment",
        ...(reference ? { reference } : {}),
      },
    ];
  }
  if (
    contentType === "file" ||
    "file_id" in value ||
    "file_name" in value
  ) {
    const reference =
      asString(value.file_id) || asString(value.file_name) || undefined;
    return [
      {
        type: "file_reference",
        label: asString(value.file_name, "File attachment"),
        ...(reference ? { reference } : {}),
      },
    ];
  }
  for (const key of ["text", "content", "value", "caption"]) {
    if (key in value) {
      const parts = parseContentParts(value[key]);
      if (parts.length > 0) return parts;
    }
  }
  if (Object.keys(value).length > 0) {
    return [
      {
        type: "unknown",
        ...(contentType ? { contentType } : {}),
        description: "Unsupported structured content retained in source metadata.",
      },
    ];
  }
  return [];
}

export function contentPartsToText(parts: ContentPart[]): string {
  return parts
    .map((part) => {
      switch (part.type) {
        case "text":
        case "markdown":
        case "code":
        case "execution_output":
          return part.text;
        case "file_content":
          return part.text;
        case "tool_call":
        case "tool_result":
        case "structured_data":
        case "image_metadata":
        case "audio_metadata":
          return JSON.stringify(part.value);
        case "citation":
        case "image_reference":
        case "audio_reference":
        case "file_reference":
          return `[${part.label}]`;
        case "artifact":
          return `[Artifact: ${part.name}]`;
        case "unknown":
          return `[Unsupported content${part.contentType ? `: ${part.contentType}` : ""}]`;
      }
    })
    .filter(Boolean)
    .join("\n");
}

export interface ParsedExport {
  source: ImportedThread["source"];
  threads: ImportedThread[];
  warnings: ImportWarning[];
  redactions: number;
}
