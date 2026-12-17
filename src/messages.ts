import type { ContentBlockParam, MessageParam } from "./types.ts";

function isThinkingBlock(block: unknown): boolean {
  return (
    typeof block === "object" &&
    block !== null &&
    "type" in block &&
    ((block as { type?: unknown }).type === "thinking" ||
      (block as { type?: unknown }).type === "redacted_thinking")
  );
}

/**
 * Remove thinking / redacted_thinking blocks from a conversation.
 *
 * Claude's history-editing check binds thinking blocks to the exact prefix
 * (system prompt, tools, earlier messages) they were produced under. Within a
 * single tool-use trajectory we therefore keep thinking blocks intact, but at
 * a turn boundary or after compaction we strip them: any prefix change (a
 * /model switch, a permission-mode change, a summary replacing old turns)
 * would otherwise make replayed blocks invalid. Assistant messages that end
 * up empty are dropped.
 */
export function stripThinkingBlocks(messages: MessageParam[]): MessageParam[] {
  const result: MessageParam[] = [];
  for (const message of messages) {
    if (message.role !== "assistant" || typeof message.content === "string") {
      result.push(message);
      continue;
    }
    if (!Array.isArray(message.content)) {
      result.push(message);
      continue;
    }
    let removed = false;
    const filtered = (message.content as ContentBlockParam[]).filter((block) => {
      if (isThinkingBlock(block)) {
        removed = true;
        return false;
      }
      return true;
    });
    if (!removed) {
      result.push(message);
    } else if (filtered.length > 0) {
      result.push({ role: "assistant", content: filtered });
    }
  }
  return result;
}
