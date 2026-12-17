/**
 * Core shared types for ccpri.
 *
 * API-facing message and content-block types come from the official Anthropic
 * SDK, so we never duplicate wire types by hand.
 */
import type Anthropic from "@anthropic-ai/sdk";

export type MessageParam = Anthropic.MessageParam;
export type ContentBlockParam = Anthropic.ContentBlockParam;
export type AssistantContentBlock = Anthropic.ContentBlock;
export type ToolUseBlock = Anthropic.ToolUseBlock;
export type ToolResultBlockParam = Anthropic.ToolResultBlockParam;
export type ApiTool = Anthropic.Tool;
export type ApiMessage = Anthropic.Message;
export type ModelStreamEvent = Anthropic.MessageStreamEvent;

export type Usage = {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
};

export const EMPTY_USAGE: Usage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
};

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheCreationInputTokens:
      a.cacheCreationInputTokens + b.cacheCreationInputTokens,
    cacheReadInputTokens: a.cacheReadInputTokens + b.cacheReadInputTokens,
  };
}

export function usageFromSdk(u: Anthropic.Usage): Usage {
  return {
    inputTokens: u.input_tokens ?? 0,
    outputTokens: u.output_tokens ?? 0,
    cacheCreationInputTokens: u.cache_creation_input_tokens ?? 0,
    cacheReadInputTokens: u.cache_read_input_tokens ?? 0,
  };
}

export type PermissionMode =
  | "default"
  | "acceptEdits"
  | "plan"
  | "bypassPermissions";

export const PERMISSION_MODES: readonly PermissionMode[] = [
  "default",
  "acceptEdits",
  "plan",
  "bypassPermissions",
];

export function isPermissionMode(value: string): value is PermissionMode {
  return (PERMISSION_MODES as readonly string[]).includes(value);
}

export type PermissionCheck =
  | { behavior: "allow" }
  | { behavior: "ask"; message?: string }
  | { behavior: "deny"; message: string };

export type PermissionDecision =
  | { behavior: "allow"; remember?: boolean }
  | { behavior: "deny"; message: string };

/** A request shown to the user (or non-interactive approver) when a tool asks. */
export type PermissionRequest = {
  toolName: string;
  input: Record<string, unknown>;
  /** Human-readable one-line summary, e.g. "Run command: npm test". */
  message: string;
  /** Rule that would be remembered by "always allow", e.g. Bash(npm test). */
  rule: string;
  signal: AbortSignal;
};

export type CanUseTool = (
  request: PermissionRequest,
) => Promise<PermissionDecision>;

/** Ephemeral and canonical events emitted by query(). */
export type QueryEvent =
  | { type: "stream_request_start" }
  | { type: "text_delta"; text: string }
  | { type: "message"; message: MessageParam }
  | { type: "usage"; usage: Usage; model: string; source: "main" | "compact" }
  | { type: "system"; level: "info" | "warning" | "error"; text: string }
  | {
      type: "compact";
      messages: MessageParam[];
      summary: string;
      preTokens: number;
      postTokens: number;
      trigger: "auto" | "manual" | "reactive";
    }
  | { type: "tombstone" };

export type Terminal =
  | { reason: "completed" }
  | { reason: "max_turns"; turnCount: number }
  | { reason: "aborted_streaming" }
  | { reason: "aborted_tools" }
  | { reason: "model_error"; message: string }
  | { reason: "blocking_limit" }
  | { reason: "prompt_too_long" }
  | { reason: "max_output_tokens" }
  | { reason: "refusal" };

export const TERMINAL_REASON_TEXT: Record<Terminal["reason"], string> = {
  completed: "completed",
  max_turns: "max turns reached",
  aborted_streaming: "aborted during model streaming",
  aborted_tools: "aborted during tool execution",
  model_error: "model error",
  blocking_limit: "context limit exceeded",
  prompt_too_long: "prompt too long",
  max_output_tokens: "maximum output tokens reached",
  refusal: "model refused the request",
};
