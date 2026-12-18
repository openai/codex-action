import { TextDecoder } from "node:util";

const TOKEN_FIELDS = [
  "input_tokens",
  "cached_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
] as const;

type TokenUsage = Record<(typeof TOKEN_FIELDS)[number], number>;

// Bound buffering even when a child never terminates a JSONL record.
const MAX_LINE_LENGTH = 16 * 1024 * 1024;

export class TokenUsageReader {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  private pending = "";
  private usage: TokenUsage | undefined;
  private error: string | undefined;

  write(chunk: Buffer): void {
    if (this.error) return;

    let text: string;
    try {
      text = this.decoder.decode(chunk, { stream: true });
    } catch {
      this.error = "invalid UTF-8 in JSONL stream";
      return;
    }
    let start = 0;
    while (start < text.length) {
      const newline = text.indexOf("\n", start);
      const end = newline === -1 ? text.length : newline;
      if (this.pending.length + end - start > MAX_LINE_LENGTH) {
        this.error = "a JSONL record exceeds the size limit";
        return;
      }
      this.pending += text.slice(start, end);
      if (newline === -1) return;

      this.readLine(this.pending);
      this.pending = "";
      if (this.error) return;
      start = newline + 1;
    }
  }

  finish(): TokenUsage {
    if (this.error) throw new Error(`Codex token usage unavailable: ${this.error}.`);
    try {
      this.decoder.decode();
    } catch {
      throw new Error("Codex token usage unavailable: incomplete UTF-8 sequence.");
    }
    if (this.pending.length) {
      throw new Error("Codex token usage unavailable: incomplete JSONL record.");
    }
    if (!this.usage) {
      throw new Error("Codex token usage unavailable: missing turn.completed record.");
    }
    return this.usage;
  }

  private readLine(line: string): void {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      // A parse error can include part of the original event text.
      this.error = "malformed JSONL record";
      return;
    }
    if (!isObject(event) || typeof event.type !== "string") {
      this.error = "invalid JSONL event";
      return;
    }
    if (event.type !== "turn.completed") return;

    if (this.usage) {
      this.error = "duplicate turn.completed record";
      return;
    }
    const usage = event.usage;
    if (!isObject(usage) || !hasValidTokenCounts(usage)) {
      this.error = "invalid turn.completed usage";
      return;
    }
    // The CLI uses all zeros when it has not received a usage update.
    if (TOKEN_FIELDS.every((field) => usage[field] === 0)) {
      this.error = "all token counts are zero";
      return;
    }
    this.usage = {
      input_tokens: usage.input_tokens,
      cached_input_tokens: usage.cached_input_tokens,
      output_tokens: usage.output_tokens,
      reasoning_output_tokens: usage.reasoning_output_tokens,
    };
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasValidTokenCounts(value: Record<string, unknown>): value is TokenUsage {
  return TOKEN_FIELDS.every((field) => {
    const count = value[field];
    return typeof count === "number" && Number.isSafeInteger(count) && count >= 0;
  });
}
