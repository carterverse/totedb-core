export interface TextChunk {
  ordinal: number;
  content: string;
}

/**
 * Character-based chunking is intentionally deterministic and dependency-free.
 * It prefers paragraph and sentence boundaries while retaining overlap.
 */
export function chunkText(
  input: string,
  maxChars = 4_000,
  overlapChars = 500,
): TextChunk[] {
  const text = input.replace(/\r\n/g, "\n").trim();
  if (!text) return [];
  if (maxChars < 200) throw new Error("maxChars must be at least 200");
  if (overlapChars < 0 || overlapChars >= maxChars) {
    throw new Error("overlapChars must be non-negative and smaller than maxChars");
  }

  const chunks: TextChunk[] = [];
  let start = 0;

  while (start < text.length) {
    let end = Math.min(start + maxChars, text.length);

    if (end < text.length) {
      const window = text.slice(start, end);
      const boundaries = [
        window.lastIndexOf("\n\n"),
        window.lastIndexOf(". "),
        window.lastIndexOf("? "),
        window.lastIndexOf("! "),
        window.lastIndexOf("\n"),
        window.lastIndexOf(" "),
      ];
      const best = Math.max(...boundaries);
      if (best >= Math.floor(maxChars * 0.6)) {
        end = start + best + 1;
      }
    }

    const content = text.slice(start, end).trim();
    if (content) {
      chunks.push({ ordinal: chunks.length, content });
    }

    if (end >= text.length) break;
    const nextStart = Math.max(end - overlapChars, start + 1);
    start = nextStart;
  }

  return chunks;
}

export function toFtsQuery(input: string): string {
  const terms = input
    .normalize("NFKC")
    .match(/[\p{L}\p{N}_-]+/gu)
    ?.filter((term) => term.length > 1)
    .slice(0, 16);

  if (!terms?.length) {
    throw new Error("Search query must contain at least one word or number.");
  }

  return terms.map((term) => `"${term.replaceAll('"', '""')}"*`).join(" OR ");
}
