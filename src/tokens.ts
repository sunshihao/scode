import type { ApiTool, ContentBlockParam, MessageParam, Usage } from "./types.ts";

/** Rough token estimate: ~4 ASCII chars per token, ~1 token per non-ASCII char. */
export function estimateTextTokens(text: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii++;
    else nonAscii++;
  }
  return Math.ceil(ascii / 4 + nonAscii);
}

function estimateBlockTokens(block: ContentBlockParam): number {
  switch (block.type) {
    case "text":
      return 4 + estimateTextTokens(block.text);
    case "tool_use":
      return (
        10 +
        estimateTextTokens(block.name) +
        estimateTextTokens(JSON.stringify(block.input ?? {}))
      );
    case "tool_result": {
      const content = block.content;
      if (typeof content === "string") {
        return 8 + estimateTextTokens(content);
      }
      if (Array.isArray(content)) {
        let total = 8;
        for (const inner of content) {
          if (inner.type === "text") total += estimateTextTokens(inner.text);
          else total += estimateTextTokens(JSON.stringify(inner));
        }
        return total;
      }
      return 8;
    }
    case "thinking":
      return 16 + estimateTextTokens(block.thinking ?? "");
    case "redacted_thinking":
      return 16;
    default:
      return 8 + estimateTextTokens(JSON.stringify(block));
  }
}

export function estimateMessageTokens(message: MessageParam): number {
  if (typeof message.content === "string") {
    return 4 + estimateTextTokens(message.content);
  }
  if (Array.isArray(message.content)) {
    let total = 4;
    for (const block of message.content) {
      total += estimateBlockTokens(block as ContentBlockParam);
    }
    return total;
  }
  return 4;
}

export function estimateConversationTokens(
  messages: MessageParam[],
  systemPrompt: string,
  tools: ApiTool[],
): number {
  let total = estimateTextTokens(systemPrompt) + 16;
  if (tools.length > 0) {
    total += 32 + estimateTextTokens(JSON.stringify(tools));
  }
  for (const message of messages) {
    total += estimateMessageTokens(message);
  }
  return total;
}

/** Context size after a response: all input tokens plus generated output. */
export function contextTokensFromUsage(usage: Usage): number {
  return (
    usage.inputTokens +
    usage.cacheCreationInputTokens +
    usage.cacheReadInputTokens +
    usage.outputTokens
  );
}
