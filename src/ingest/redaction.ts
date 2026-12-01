import type { ContentPart } from "../types.js";

const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret)\s*[:=]\s*["']?[^"'\s,}]{8,}/gi,
  /([?&](?:token|signature|sig|key|secret)=)[^&#\s]+/gi,
];

export interface RedactionResult<T> {
  value: T;
  count: number;
}

function isSecretKey(key: string): boolean {
  return /(?:^|[_-])(?:password|secret|token|api[_-]?key)(?:$|[_-])/i.test(
    key,
  );
}

export function redactText(input: string): RedactionResult<string> {
  let count = 0;
  let value = input;
  for (const pattern of SECRET_PATTERNS) {
    value = value.replace(pattern, (_match, prefixOrOffset: string | number) => {
      count += 1;
      return typeof prefixOrOffset === "string" ? `${prefixOrOffset}[REDACTED]` : "[REDACTED]";
    });
  }
  return { value, count };
}

export function redactUnknown(input: unknown): RedactionResult<unknown> {
  if (typeof input === "string") return redactText(input);
  if (Array.isArray(input)) {
    let count = 0;
    const value = input.map((item) => {
      const redacted = redactUnknown(item);
      count += redacted.count;
      return redacted.value;
    });
    return { value, count };
  }
  if (typeof input !== "object" || input === null) {
    return { value: input, count: 0 };
  }
  let count = 0;
  const value = Object.fromEntries(
    Object.entries(input).map(([key, item]) => {
      if (isSecretKey(key)) {
        if (item !== "[REDACTED]") count += 1;
        return [key, "[REDACTED]"];
      }
      const redacted = redactUnknown(item);
      count += redacted.count;
      return [key, redacted.value];
    }),
  );
  return { value, count };
}

export function redactContentParts(
  parts: ContentPart[],
): RedactionResult<ContentPart[]> {
  let count = 0;
  const value = parts.map((part): ContentPart => {
    if ("reference" in part && part.reference) {
      const redacted = redactText(part.reference);
      count += redacted.count;
      return { ...part, reference: redacted.value } as ContentPart;
    }
    if (
      part.type === "tool_call" ||
      part.type === "tool_result" ||
      part.type === "structured_data" ||
      part.type === "image_metadata" ||
      part.type === "audio_metadata"
    ) {
      const redacted = redactUnknown(part.value);
      count += redacted.count;
      return { ...part, value: redacted.value } as ContentPart;
    }
    return part;
  });
  return { value, count };
}
