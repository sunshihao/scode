/**
 * Core agent loop for ccpri, modeled on Claude Code's `query()`:
 *
 *   - one async generator per user turn, yielding stream/UI events and
 *     returning a Terminal reason
 *   - immutable params + mutable cross-iteration State
 *   - pre-request auto-compaction and a hard context limit
 *   - streaming model call with fallback model, reactive compaction and
 *     max_tokens recovery
 *   - tool orchestration: read-only batches run concurrently, writes run
 *     serially; every tool_use always gets a matching tool_result
 *   - maxTurns enforcement at the turn boundary
 */
import { AnthropicModelClient } from "./api/client.ts";
import {
  formatApiError,
  isAbortError,
  isOverloadedError,
  isPromptTooLongError,
} from "./api/errors.ts";
import type { CallModel } from "./api/model.ts";
import { compactConversation } from "./compact.ts";
import { stripThinkingBlocks } from "./messages.ts";
import { PermissionManager } from "./permissions.ts";
import { maxOutputTokensForModel } from "./models.ts";
import { estimateConversationTokens } from "./tokens.ts";
import {
  allTools,
  findTool,
  getToolsForMode,
  toApiTools,
} from "./tools/registry.ts";
import { validateInput } from "./tools/schema.ts";
import type { FileState, Tool, ToolContext, ToolResult } from "./tools/types.ts";
import {
  usageFromSdk,
  type ApiMessage,
  type ApiTool,
  type CanUseTool,
  type ContentBlockParam,
  type MessageParam,
  type PermissionDecision,
  type QueryEvent,
  type Terminal,
  type ToolResultBlockParam,
  type ToolUseBlock,
} from "./types.ts";

export const AUTO_COMPACT_RATIO = 0.8;
export const HARD_CONTEXT_LIMIT_RATIO = 0.95;
export const MAX_OUTPUT_TOKENS_RECOVERY_LIMIT = 2;
export const MAX_TOOL_RESULT_CHARS = 50_000;

export type CompactFn = typeof compactConversation;

export type QueryParams = {
  /** Full conversation history including the latest user message. */
  messages: MessageParam[];
  systemPrompt: string;
  /** Tools available before mode filtering (defaults to the built-in registry). */
  tools?: Tool[];
  model: string;
  fallbackModel?: string;
  maxTokens: number;
  /** Maximum model requests in this turn (turnCount starts at 1). */
  maxTurns?: number;
  contextWindow: number;
  autoCompact?: boolean;
  /** Attach a top-level cache_control breakpoint to main requests (default true). */
  promptCaching?: boolean;
  signal: AbortSignal;
  canUseTool: CanUseTool;
  permissionManager: PermissionManager;
  cwd: string;
  /** Shared read-before-edit cache; defaults to a fresh map per query() call. */
  fileState?: FileState;
  /** Injected model stream (tests); defaults to a real SDK-backed client. */
  callModel?: CallModel;
  /** API client options used when callModel is not injected. */
  clientOptions?: ConstructorParameters<typeof AnthropicModelClient>[0];
  /** Injectable compaction implementation for tests. */
  compact?: CompactFn;
};

type State = {
  messages: MessageParam[];
  turnCount: number;
  model: string;
  maxOutputTokensOverride: number | undefined;
  maxOutputTokensRecoveryCount: number;
  hasAttemptedReactiveCompact: boolean;
  fallbackUsed: boolean;
};

type ToolBatchRuntime = {
  cwd: string;
  signal: AbortSignal;
  fileState: FileState;
  permissionManager: PermissionManager;
  canUseTool: CanUseTool;
  activeTools: Tool[];
};

type PreparedCall =
  | {
      kind: "run";
      toolUse: ToolUseBlock;
      tool: Tool<Record<string, unknown>>;
      input: Record<string, unknown>;
    }
  | { kind: "result"; toolUse: ToolUseBlock; block: ToolResultBlockParam };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorToolBlock(toolUseId: string, message: string): ToolResultBlockParam {
  return {
    type: "tool_result",
    tool_use_id: toolUseId,
    content: message,
    is_error: true,
  };
}

function isToolUseBlock(block: unknown): block is ToolUseBlock {
  return (
    typeof block === "object" &&
    block !== null &&
    "type" in block &&
    (block as { type?: unknown }).type === "tool_use"
  );
}

function makeModelRequest(
  params: QueryParams,
  state: State,
  messages: MessageParam[],
  tools: ApiTool[],
) {
  return {
    model: state.model,
    system: params.systemPrompt,
    messages,
    tools,
    maxTokens: state.maxOutputTokensOverride ?? params.maxTokens,
    signal: params.signal,
    purpose: "main" as const,
    promptCaching: params.promptCaching ?? true,
  };
}

async function prepareToolCall(
  toolUse: ToolUseBlock,
  runtime: ToolBatchRuntime,
): Promise<PreparedCall> {
  const rawTool = runtime.activeTools.find((t) => t.name === toolUse.name);
  if (!rawTool) {
    const known = findTool(toolUse.name);
    const message = known
      ? `Tool ${toolUse.name} is not available in ${runtime.permissionManager.mode} mode.`
      : `Unknown tool: ${toolUse.name}. Available tools: ${runtime.activeTools
          .map((t) => t.name)
          .join(", ")}.`;
    return { kind: "result", toolUse, block: errorToolBlock(toolUse.id, message) };
  }
  const validation = validateInput(rawTool.inputSchema, toolUse.input ?? {});
  if (!validation.ok) {
    return {
      kind: "result",
      toolUse,
      block: errorToolBlock(
        toolUse.id,
        `Invalid input for ${rawTool.name}: ${validation.error}`,
      ),
    };
  }
  const tool = rawTool as unknown as Tool<Record<string, unknown>>;
  const evaluation = await runtime.permissionManager.evaluate(
    tool,
    validation.value,
    {
      cwd: runtime.cwd,
      signal: runtime.signal,
      fileState: runtime.fileState,
    },
  );
  if (evaluation.decision === "deny") {
    return {
      kind: "result",
      toolUse,
      block: errorToolBlock(toolUse.id, evaluation.message),
    };
  }
  if (evaluation.decision === "ask") {
    if (runtime.signal.aborted) {
      return {
        kind: "result",
        toolUse,
        block: errorToolBlock(toolUse.id, "Interrupted by user before permission was granted."),
      };
    }
    let decision: PermissionDecision;
    try {
      decision = await runtime.canUseTool(evaluation.request!);
    } catch (error) {
      decision = {
        behavior: "deny",
        message: `Permission prompt failed: ${errorMessage(error)}`,
      };
    }
    if (runtime.signal.aborted) {
      return {
        kind: "result",
        toolUse,
        block: errorToolBlock(toolUse.id, "Interrupted by user before tool execution."),
      };
    }
    if (decision.behavior !== "allow") {
      return {
        kind: "result",
        toolUse,
        block: errorToolBlock(
          toolUse.id,
          decision.message || `Permission denied for ${tool.name}.`,
        ),
      };
    }
    if (decision.remember) {
      runtime.permissionManager.addAllowRule(evaluation.rule);
    }
  }
  return { kind: "run", toolUse, tool, input: validation.value };
}

async function executePreparedCall(
  prepared: PreparedCall,
  runtime: ToolBatchRuntime,
): Promise<ToolResultBlockParam> {
  if (prepared.kind === "result") return prepared.block;
  const toolCtx: ToolContext = {
    cwd: runtime.cwd,
    signal: runtime.signal,
    fileState: runtime.fileState,
    permissionMode: runtime.permissionManager.mode,
  };
  let result: ToolResult;
  try {
    result = await prepared.tool.call(prepared.input, toolCtx);
  } catch (error) {
    return errorToolBlock(
      prepared.toolUse.id,
      `Tool ${prepared.tool.name} failed: ${errorMessage(error)}`,
    );
  }
  let content =
    typeof result.content === "string"
      ? result.content
      : JSON.stringify(result.content);
  if (content.length > MAX_TOOL_RESULT_CHARS) {
    content =
      content.slice(0, MAX_TOOL_RESULT_CHARS) +
      `\n... [tool result truncated: ${content.length - MAX_TOOL_RESULT_CHARS} chars omitted]`;
  }
  const block: ToolResultBlockParam = {
    type: "tool_result",
    tool_use_id: prepared.toolUse.id,
    content,
  };
  if (result.isError) block.is_error = true;
  return block;
}

/**
 * Execute one assistant turn's tool calls. Consecutive read-only tools are
 * prepared in order and executed concurrently; all others run one at a time.
 * Returns one result block per tool_use, in the original order.
 */
export async function runToolCalls(
  toolUses: ToolUseBlock[],
  runtime: ToolBatchRuntime,
): Promise<{ blocks: ToolResultBlockParam[]; aborted: boolean }> {
  const blocks: ToolResultBlockParam[] = [];
  const interrupted = (toolUse: ToolUseBlock): ToolResultBlockParam =>
    errorToolBlock(toolUse.id, "Interrupted by user before tool execution.");
  let i = 0;
  while (i < toolUses.length) {
    if (runtime.signal.aborted) {
      for (; i < toolUses.length; i++) blocks.push(interrupted(toolUses[i]!));
      break;
    }
    const current = toolUses[i]!;
    const currentTool = runtime.activeTools.find((t) => t.name === current.name);
    const readOnlyGroup = currentTool?.readOnly === true;
    const group: ToolUseBlock[] = [current];
    i++;
    if (readOnlyGroup) {
      while (i < toolUses.length) {
        const next = toolUses[i]!;
        const nextTool = runtime.activeTools.find((t) => t.name === next.name);
        if (nextTool?.readOnly !== true) break;
        group.push(next);
        i++;
      }
    }
    const prepared: PreparedCall[] = [];
    for (const toolUse of group) {
      if (runtime.signal.aborted) {
        prepared.push({ kind: "result", toolUse, block: interrupted(toolUse) });
      } else {
        prepared.push(await prepareToolCall(toolUse, runtime));
      }
    }
    if (group.length === 1) {
      const only = prepared[0]!;
      if (only.kind === "run" && runtime.signal.aborted) {
        blocks.push(interrupted(only.toolUse));
      } else {
        blocks.push(await executePreparedCall(only, runtime));
      }
    } else {
      const results = await Promise.all(
        prepared.map((entry) => {
          if (entry.kind === "run" && runtime.signal.aborted) {
            return Promise.resolve(interrupted(entry.toolUse));
          }
          return executePreparedCall(entry, runtime);
        }),
      );
      blocks.push(...results);
    }
  }
  return { blocks, aborted: runtime.signal.aborted };
}

export async function* query(
  params: QueryParams,
): AsyncGenerator<QueryEvent, Terminal, void> {
  const baseTools = params.tools ?? allTools;
  const callModel =
    params.callModel ?? new AnthropicModelClient(params.clientOptions).callModel;
  const compactFn = params.compact ?? compactConversation;
  const fileState: FileState = params.fileState ?? new Map();

  // Strip thinking blocks from earlier turns before the first request; blocks
  // produced during this turn stay intact across its tool-use rounds.
  let state: State = {
    messages: [...stripThinkingBlocks(params.messages)],
    turnCount: 1,
    model: params.model,
    maxOutputTokensOverride: undefined,
    maxOutputTokensRecoveryCount: 0,
    hasAttemptedReactiveCompact: false,
    fallbackUsed: false,
  };

  while (true) {
    const { messages, turnCount } = state;
    // Snapshot the mode once per model request; system prompt/tools stay
    // consistent for the duration of a request and its tool batch.
    const activeTools = getToolsForMode(params.permissionManager.mode, baseTools);
    const apiTools = toApiTools(activeTools);

    yield { type: "stream_request_start" };

    let messagesForQuery: MessageParam[] = [...messages];
    let estimatedTokens = estimateConversationTokens(
      messagesForQuery,
      params.systemPrompt,
      apiTools,
    );

    // ── Auto-compaction before the request ──────────────────────────────
    const autoCompactEnabled = params.autoCompact !== false;
    if (
      autoCompactEnabled &&
      estimatedTokens > params.contextWindow * AUTO_COMPACT_RATIO &&
      messagesForQuery.length > 1
    ) {
      try {
        const result = await compactFn({
          messages: messagesForQuery,
          model: state.model,
          maxTokens: params.maxTokens,
          signal: params.signal,
          contextWindow: params.contextWindow,
          callModel,
        });
        yield { type: "usage", usage: result.usage, model: result.model, source: "compact" };
        messagesForQuery = result.messages;
        estimatedTokens = estimateConversationTokens(
          messagesForQuery,
          params.systemPrompt,
          apiTools,
        );
        yield {
          type: "compact",
          messages: result.messages,
          summary: result.summary,
          preTokens: result.preTokens,
          postTokens: result.postTokens,
          trigger: "auto",
        };
      } catch (error) {
        if (isAbortError(error, params.signal)) {
          return { reason: "aborted_streaming" };
        }
        yield {
          type: "system",
          level: "warning",
          text: `Auto-compaction failed: ${formatApiError(error)}`,
        };
      }
    }

    if (estimatedTokens > params.contextWindow * HARD_CONTEXT_LIMIT_RATIO) {
      yield {
        type: "system",
        level: "error",
        text:
          `Conversation is estimated at ~${estimatedTokens.toLocaleString()} tokens, which exceeds ` +
          `the context window limit (${params.contextWindow.toLocaleString()} tokens). ` +
          "Run /compact or start a new session.",
      };
      return { reason: "blocking_limit" };
    }

    // ── Model request with retry paths ──────────────────────────────────
    let response: ApiMessage | undefined;
    let partialText = "";

    attemptLoop: while (true) {
      if (params.signal.aborted) return { reason: "aborted_streaming" };
      partialText = "";
      try {
        const stream = callModel(
          makeModelRequest(params, state, messagesForQuery, apiTools),
        );
        while (true) {
          const step = await stream.next();
          if (step.done) {
            response = step.value;
            break;
          }
          if (step.value.type === "text_delta") {
            partialText += step.value.text;
            yield { type: "text_delta", text: step.value.text };
          }
        }
        break;
      } catch (error) {
        if (isAbortError(error, params.signal)) {
          return { reason: "aborted_streaming" };
        }
        if (
          isPromptTooLongError(error) &&
          !state.hasAttemptedReactiveCompact &&
          messagesForQuery.length > 1
        ) {
          state = { ...state, hasAttemptedReactiveCompact: true };
          if (partialText !== "") yield { type: "tombstone" };
          try {
            const result = await compactFn({
              messages: messagesForQuery,
              model: state.model,
              maxTokens: params.maxTokens,
              signal: params.signal,
              contextWindow: params.contextWindow,
              callModel,
            });
            yield { type: "usage", usage: result.usage, model: result.model, source: "compact" };
            messagesForQuery = result.messages;
            yield {
              type: "compact",
              messages: result.messages,
              summary: result.summary,
              preTokens: result.preTokens,
              postTokens: result.postTokens,
              trigger: "reactive",
            };
            continue attemptLoop;
          } catch (compactError) {
            if (isAbortError(compactError, params.signal)) {
              return { reason: "aborted_streaming" };
            }
            yield {
              type: "system",
              level: "error",
              text: `Prompt is too long and compaction failed: ${formatApiError(compactError)}`,
            };
            return { reason: "prompt_too_long" };
          }
        }
        if (
          isOverloadedError(error) &&
          params.fallbackModel &&
          !state.fallbackUsed &&
          params.fallbackModel !== state.model
        ) {
          const original = state.model;
          state = { ...state, model: params.fallbackModel, fallbackUsed: true };
          if (partialText !== "") yield { type: "tombstone" };
          yield {
            type: "system",
            level: "warning",
            text: `Model ${original} is overloaded; retrying with fallback model ${state.model}.`,
          };
          continue attemptLoop;
        }
        const message = formatApiError(error);
        yield { type: "system", level: "error", text: message };
        return { reason: "model_error", message };
      }
    }

    if (response === undefined) {
      return { reason: "model_error", message: "Model returned no response." };
    }

    const usage = usageFromSdk(response.usage);
    yield {
      type: "usage",
      usage,
      model: response.model ?? state.model,
      source: "main",
    };
    const content = response.content;
    const toolUseBlocks = content.filter(isToolUseBlock);
    const stopReason = response.stop_reason;

    // Refusals: never execute tools from a refused turn, and do not append
    // possibly truncated tool_use blocks to history.
    if (stopReason === "refusal") {
      const safeContent =
        toolUseBlocks.length > 0
          ? content.filter((block) => !isToolUseBlock(block))
          : content;
      if (safeContent.length > 0) {
        yield {
          type: "message",
          message: {
            role: "assistant",
            content: safeContent as unknown as ContentBlockParam[],
          },
        };
      }
      yield {
        type: "system",
        level: "warning",
        text: "The model declined this request (stop_reason: refusal).",
      };
      return { reason: "refusal" };
    }

    // A tool_use cut off by max_tokens may contain invalid/partial input.
    if (stopReason === "max_tokens" && toolUseBlocks.length > 0) {
      if (partialText !== "") yield { type: "tombstone" };
      const currentMax = state.maxOutputTokensOverride ?? params.maxTokens;
      const modelCap = Math.max(maxOutputTokensForModel(state.model), currentMax);
      const nextMax = Math.min(Math.max(currentMax * 2, currentMax + 1024), modelCap);
      if (
        state.maxOutputTokensRecoveryCount < MAX_OUTPUT_TOKENS_RECOVERY_LIMIT &&
        nextMax > currentMax
      ) {
        state = {
          ...state,
          maxOutputTokensOverride: nextMax,
          maxOutputTokensRecoveryCount: state.maxOutputTokensRecoveryCount + 1,
        };
        yield {
          type: "system",
          level: "warning",
          text: `Response hit max_tokens while generating a tool call; retrying with max_tokens=${nextMax}.`,
        };
        continue;
      }
      yield {
        type: "system",
        level: "error",
        text: "Response hit max_tokens while generating a tool call and could not be completed. Increase --max-tokens and retry.",
      };
      return { reason: "max_output_tokens" };
    }

    const assistantMessage: MessageParam = {
      role: "assistant",
      content: content as unknown as ContentBlockParam[],
    };
    yield { type: "message", message: assistantMessage };

    // ── Branch A: no tool calls → turn is complete ──────────────────────
    if (toolUseBlocks.length === 0) {
      if (stopReason === "max_tokens") {
        yield {
          type: "system",
          level: "warning",
          text: "Response was truncated at max_tokens. Increase --max-tokens or ask the model to continue.",
        };
        return { reason: "completed" };
      }
      if (stopReason === "pause_turn") {
        const nextTurnCount = turnCount + 1;
        if (params.maxTurns !== undefined && nextTurnCount > params.maxTurns) {
          yield {
            type: "system",
            level: "warning",
            text: `Reached max turns (${params.maxTurns}); stopping.`,
          };
          return { reason: "max_turns", turnCount: nextTurnCount };
        }
        state = {
          ...state,
          messages: [...messagesForQuery, assistantMessage],
          turnCount: nextTurnCount,
          maxOutputTokensOverride: undefined,
          maxOutputTokensRecoveryCount: 0,
          hasAttemptedReactiveCompact: false,
        };
        continue;
      }
      return { reason: "completed" };
    }

    // ── Branch B: execute tools, append tool_result user message ────────
    const runtime: ToolBatchRuntime = {
      cwd: params.cwd,
      signal: params.signal,
      fileState,
      permissionManager: params.permissionManager,
      canUseTool: params.canUseTool,
      activeTools,
    };
    const { blocks, aborted } = await runToolCalls(toolUseBlocks, runtime);
    const toolResultsMessage: MessageParam = {
      role: "user",
      content: blocks as ContentBlockParam[],
    };
    yield { type: "message", message: toolResultsMessage };

    if (aborted) {
      return { reason: "aborted_tools" };
    }

    const nextTurnCount = turnCount + 1;
    if (params.maxTurns !== undefined && nextTurnCount > params.maxTurns) {
      yield {
        type: "system",
        level: "warning",
        text: `Reached max turns (${params.maxTurns}); stopping after tool execution.`,
      };
      return { reason: "max_turns", turnCount: nextTurnCount };
    }

    state = {
      ...state,
      messages: [...messagesForQuery, assistantMessage, toolResultsMessage],
      turnCount: nextTurnCount,
      maxOutputTokensOverride: undefined,
      maxOutputTokensRecoveryCount: 0,
      hasAttemptedReactiveCompact: false,
    };
  }
}
