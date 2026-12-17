import type { CallModel } from "./api/model.ts";
import { stripThinkingBlocks } from "./messages.ts";
import { estimateConversationTokens, estimateMessageTokens } from "./tokens.ts";
import {
  usageFromSdk,
  type ContentBlockParam,
  type MessageParam,
  type Usage,
} from "./types.ts";

export type CompactOptions = {
  messages: MessageParam[];
  model: string;
  maxTokens: number;
  signal: AbortSignal;
  contextWindow: number;
  callModel: CallModel;
  /** Extra focus instructions from the user (e.g. `/compact focus on auth`). */
  instructions?: string;
  /** Override how many estimated tokens of recent messages to retain. */
  keepRecentTokens?: number;
};

export type CompactResult = {
  messages: MessageParam[];
  summary: string;
  preTokens: number;
  postTokens: number;
  usage: Usage;
  model: string;
};

const SUMMARY_MAX_TOKENS = 8192;
const MAX_TOOL_INPUT_CHARS = 4_000;
const MAX_TOOL_RESULT_CHARS = 12_000;

const SUMMARY_SYSTEM_PROMPT = `You are an expert at summarizing coding sessions for context compaction. You receive a transcript of a conversation between a user and a coding agent that has file, search, and shell tools. Produce a detailed, faithful summary that lets the agent continue the work without seeing the original messages. Do not call tools. Do not invent details that are not in the transcript. Output only the summary text.`;

function clip(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [${text.length - maxChars} chars omitted]`;
}

function clipMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.3);
  const tail = maxChars - head;
  const omitted = text.length - head - tail;
  return (
    text.slice(0, head) +
    `\n... [${omitted} chars omitted to fit the compaction request] ...\n` +
    text.slice(text.length - tail)
  );
}

function blockContentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (
        typeof block === "object" &&
        block !== null &&
        "type" in block &&
        (block as { type: unknown }).type === "text" &&
        "text" in block
      ) {
        parts.push(String((block as { text: unknown }).text));
      } else {
        parts.push(JSON.stringify(block));
      }
    }
    return parts.join("\n");
  }
  return JSON.stringify(content ?? "");
}

/** Render messages as a plain transcript for the summarizer model. */
export function renderTranscript(messages: MessageParam[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    const role = message.role.toUpperCase();
    if (typeof message.content === "string") {
      lines.push(`${role}:\n${message.content}`);
      continue;
    }
    if (!Array.isArray(message.content)) continue;
    const parts: string[] = [];
    for (const block of message.content as ContentBlockParam[]) {
      switch (block.type) {
        case "text":
          parts.push(block.text);
          break;
        case "thinking":
        case "redacted_thinking":
          break;
        case "tool_use":
          parts.push(
            `[tool_use id=${block.id} name=${block.name}]\n${clip(
              JSON.stringify(block.input ?? {}),
              MAX_TOOL_INPUT_CHARS,
            )}`,
          );
          break;
        case "tool_result":
          parts.push(
            `[tool_result id=${block.tool_use_id}${block.is_error ? " error=true" : ""}]\n${clip(
              blockContentToText(block.content),
              MAX_TOOL_RESULT_CHARS,
            )}`,
          );
          break;
        default:
          parts.push(`[${(block as { type?: string }).type ?? "block"}]`);
      }
    }
    lines.push(`${role}:\n${parts.join("\n")}`);
  }
  return lines.join("\n\n");
}

function isPlainUserMessage(message: MessageParam): boolean {
  if (message.role !== "user") return false;
  if (typeof message.content === "string") return true;
  if (!Array.isArray(message.content)) return false;
  return !message.content.some(
    (block) =>
      typeof block === "object" &&
      block !== null &&
      "type" in block &&
      (block as { type?: string }).type === "tool_result",
  );
}

/**
 * Pick the longest suffix of recent messages that starts at a plain user
 * message (never splitting a tool_use/tool_result pair) and fits the budget.
 */
export function selectRecentTail(
  messages: MessageParam[],
  keepBudgetTokens: number,
): MessageParam[] {
  let suffixTokens = 0;
  let candidate = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    suffixTokens += estimateMessageTokens(message);
    if (suffixTokens > keepBudgetTokens) break;
    if (isPlainUserMessage(message)) candidate = i;
  }
  if (candidate === -1) return [];
  return messages.slice(candidate);
}

function extractSummaryText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  for (const block of content) {
    if (
      typeof block === "object" &&
      block !== null &&
      "type" in block &&
      (block as { type: unknown }).type === "text" &&
      "text" in block
    ) {
      texts.push(String((block as { text: unknown }).text));
    }
  }
  return texts.join("\n").trim();
}

export function buildSummaryUserMessage(summary: string): MessageParam {
  return {
    role: "user",
    content:
      "<context_compaction>\n" +
      "This conversation was compacted to fit the context window. The earlier " +
      "messages are summarized below. Continue the task from this summary; do not " +
      "ask the user to repeat information that is already captured here.\n\n" +
      summary +
      "\n</context_compaction>",
  };
}

/**
 * Summarize earlier messages with the model and return a smaller conversation:
 * one summary user message followed by a recent tail of intact messages.
 */
export async function compactConversation(
  options: CompactOptions,
): Promise<CompactResult> {
  const { messages, contextWindow } = options;
  const preTokens = estimateConversationTokens(messages, "", []);
  const transcriptLimit = Math.max(20_000, Math.floor(contextWindow * 3));
  const transcript = clipMiddle(renderTranscript(messages), transcriptLimit);
  const focus = options.instructions?.trim()
    ? `\n\nAdditional focus requested by the user:\n${options.instructions.trim()}`
    : "";
  const prompt = `<conversation>\n${transcript}\n</conversation>${focus}\n\nSummarize the conversation above so the assistant can continue seamlessly. Include:\n- The user's primary request, intent, and constraints or preferences\n- Key technical concepts, file paths, symbols, and code details\n- What was done, decisions made, and why\n- Commands and tests run with their outcomes (including failures)\n- Errors encountered and how they were resolved, plus any unresolved problems\n- Pending tasks and the next concrete steps\nPreserve concrete details (exact paths, names, values) rather than vague descriptions. Output only the summary text.`;

  const stream = options.callModel({
    model: options.model,
    system: SUMMARY_SYSTEM_PROMPT,
    messages: [{ role: "user", content: prompt }],
    tools: [],
    maxTokens: SUMMARY_MAX_TOKENS,
    signal: options.signal,
    purpose: "compact",
    promptCaching: false,
  });
  let step = await stream.next();
  while (step.done !== true) {
    step = await stream.next();
  }
  const response = step.value;
  const summary = extractSummaryText(response.content);
  if (summary === "") {
    throw new Error("Compaction model returned an empty summary.");
  }

  const keepBudgetTokens =
    options.keepRecentTokens ?? Math.min(Math.floor(contextWindow * 0.15), 40_000);
  // Compaction rewrites the prefix, so retained thinking blocks would fail the
  // history-editing check; keep only non-thinking content in the recent tail.
  const tail = stripThinkingBlocks(selectRecentTail(messages, keepBudgetTokens));
  const summaryMessage = buildSummaryUserMessage(summary);
  const compacted: MessageParam[] = [summaryMessage, ...tail];
  const postTokens = estimateConversationTokens(compacted, "", []);

  return {
    messages: compacted,
    summary,
    preTokens,
    postTokens,
    usage: usageFromSdk(response.usage),
    model: response.model ?? options.model,
  };
}
