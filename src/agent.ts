import { AnthropicModelClient, type AnthropicClientOptions } from "./api/client.ts";
import type { CallModel } from "./api/model.ts";
import { compactConversation, type CompactResult } from "./compact.ts";
import { contextWindowForModel, estimateCostUsd } from "./models.ts";
import { PermissionManager } from "./permissions.ts";
import { buildSystemPrompt, loadProjectInstructions } from "./prompt.ts";
import { query, type CompactFn } from "./query.ts";
import { SessionStore } from "./session.ts";
import { contextTokensFromUsage, estimateConversationTokens } from "./tokens.ts";
import { getToolsForMode, toApiTools } from "./tools/registry.ts";
import type { FileState } from "./tools/types.ts";
import {
  addUsage,
  EMPTY_USAGE,
  type CanUseTool,
  type MessageParam,
  type QueryEvent,
  type Terminal,
  type Usage,
} from "./types.ts";

export type AgentOptions = {
  cwd: string;
  model: string;
  fallbackModel?: string;
  maxTokens: number;
  maxTurns?: number;
  /** Override auto-detected context window for the model. */
  contextWindow?: number;
  autoCompact: boolean;
  /** Attach cache_control breakpoints on main requests (default true). */
  promptCaching?: boolean;
  permissionManager: PermissionManager;
  configDir?: string;
  /** Existing session to resume; when omitted a new session is created. */
  sessionStore?: SessionStore;
  callModel?: CallModel;
  clientOptions?: AnthropicClientOptions;
  compact?: CompactFn;
  customSystemPrompt?: string;
  appendSystemPrompt?: string;
  projectInstructions?: string;
};

export type SendOptions = {
  signal: AbortSignal;
  canUseTool: CanUseTool;
  onEvent?: (event: QueryEvent) => void | Promise<void>;
};

export type RunSummary = {
  terminal: Terminal;
  finalText: string;
  /** Number of model requests made in this run (including compaction calls? no). */
  turns: number;
  usage: Usage;
  costUsd: number | null;
  sessionId: string;
  model: string;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assistantText(message: MessageParam): string {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return "";
  const parts: string[] = [];
  for (const block of message.content) {
    if (
      typeof block === "object" &&
      block !== null &&
      "type" in block &&
      (block as { type?: string }).type === "text" &&
      "text" in block
    ) {
      parts.push(String((block as { text: unknown }).text));
    }
  }
  return parts.join("\n");
}

/**
 * Stateful session wrapper around query(): owns conversation history,
 * persistence, usage totals and the read-before-edit file cache.
 */
export class AgentSession {
  readonly cwd: string;
  readonly permissionManager: PermissionManager;
  readonly fallbackModel?: string;
  readonly maxTokens: number;
  readonly maxTurns?: number;
  readonly autoCompact: boolean;
  readonly promptCaching: boolean;
  /** Replaced by clear(); otherwise immutable for the session lifetime. */
  session: SessionStore;
  readonly fileState: FileState = new Map();

  model: string;
  lastContextTokens: number | null = null;

  private readonly contextWindowOverride?: number;
  private readonly configDir?: string;
  private readonly callModel: CallModel;
  private readonly compactImpl: CompactFn;
  private readonly customSystemPrompt?: string;
  private readonly appendSystemPrompt?: string;
  private readonly projectInstructions: string;

  private constructor(options: AgentOptions, session: SessionStore, projectInstructions: string) {
    this.cwd = options.cwd;
    this.model = options.model;
    this.fallbackModel = options.fallbackModel;
    this.maxTokens = options.maxTokens;
    this.maxTurns = options.maxTurns;
    this.contextWindowOverride = options.contextWindow;
    this.autoCompact = options.autoCompact;
    this.promptCaching = options.promptCaching ?? true;
    this.permissionManager = options.permissionManager;
    this.configDir = options.configDir;
    this.session = session;
    this.projectInstructions = projectInstructions;
    this.callModel =
      options.callModel ?? new AnthropicModelClient(options.clientOptions).callModel;
    this.compactImpl = options.compact ?? compactConversation;
    this.customSystemPrompt = options.customSystemPrompt;
    this.appendSystemPrompt = options.appendSystemPrompt;
  }

  static async create(options: AgentOptions): Promise<AgentSession> {
    const projectInstructions =
      options.projectInstructions ?? (await loadProjectInstructions(options.cwd));
    const session =
      options.sessionStore ??
      (await SessionStore.create({
        cwd: options.cwd,
        model: options.model,
        configDir: options.configDir,
      }));
    return new AgentSession(
      { ...options, projectInstructions },
      session,
      projectInstructions,
    );
  }

  get contextWindow(): number {
    return this.contextWindowOverride ?? contextWindowForModel(this.model);
  }

  get history(): MessageParam[] {
    return this.session.history;
  }

  buildSystemPromptText(): string {
    return buildSystemPrompt({
      cwd: this.cwd,
      model: this.model,
      permissionMode: this.permissionManager.mode,
      projectInstructions: this.projectInstructions,
      customSystemPrompt: this.customSystemPrompt,
      appendSystemPrompt: this.appendSystemPrompt,
    });
  }

  estimatedContextTokens(): number {
    const tools = toApiTools(getToolsForMode(this.permissionManager.mode));
    return estimateConversationTokens(
      this.session.history,
      this.buildSystemPromptText(),
      tools,
    );
  }

  /** Run one user turn end-to-end. Events are delivered through onEvent. */
  async send(userInput: string, options: SendOptions): Promise<RunSummary> {
    const emit = async (event: QueryEvent): Promise<void> => {
      await options.onEvent?.(event);
    };

    const userMessage: MessageParam = {
      role: "user",
      content: [{ type: "text", text: userInput }],
    };
    try {
      await this.session.appendMessage(userMessage);
    } catch (error) {
      await emit({
        type: "system",
        level: "warning",
        text: `Failed to persist user message: ${errorMessage(error)}`,
      });
    }

    let turns = 0;
    let runUsage: Usage = EMPTY_USAGE;
    const runUsageByModel = new Map<string, Usage>();
    let finalText = "";
    let terminal: Terminal;

    const generator = query({
      messages: [...this.session.history],
      systemPrompt: this.buildSystemPromptText(),
      model: this.model,
      fallbackModel: this.fallbackModel,
      maxTokens: this.maxTokens,
      maxTurns: this.maxTurns,
      contextWindow: this.contextWindow,
      autoCompact: this.autoCompact,
      promptCaching: this.promptCaching,
      signal: options.signal,
      canUseTool: options.canUseTool,
      permissionManager: this.permissionManager,
      cwd: this.cwd,
      fileState: this.fileState,
      callModel: this.callModel,
      compact: this.compactImpl,
    });

    try {
      while (true) {
        const step = await generator.next();
        if (step.done) {
          terminal = step.value;
          break;
        }
        const event = step.value;
        if (event.type === "stream_request_start") {
          turns++;
        } else if (event.type === "usage") {
          runUsage = addUsage(runUsage, event.usage);
          runUsageByModel.set(
            event.model,
            addUsage(runUsageByModel.get(event.model) ?? EMPTY_USAGE, event.usage),
          );
          if (event.source === "main") {
            this.lastContextTokens = contextTokensFromUsage(event.usage);
          }
          try {
            await this.session.appendUsage(event.usage, event.model);
          } catch (error) {
            await emit({
              type: "system",
              level: "warning",
              text: `Failed to persist usage: ${errorMessage(error)}`,
            });
          }
        } else if (event.type === "compact") {
          try {
            await this.session.appendCompact(event.messages, {
              summary: event.summary,
              preTokens: event.preTokens,
              postTokens: event.postTokens,
            });
          } catch (error) {
            await emit({
              type: "system",
              level: "warning",
              text: `Failed to persist compaction: ${errorMessage(error)}`,
            });
          }
        } else if (event.type === "message") {
          try {
            await this.session.appendMessage(event.message);
          } catch (error) {
            await emit({
              type: "system",
              level: "warning",
              text: `Failed to persist message: ${errorMessage(error)}`,
            });
          }
          if (event.message.role === "assistant") {
            const text = assistantText(event.message);
            if (text !== "") finalText = text;
          }
        }
        await emit(event);
      }
    } catch (error) {
      terminal = { reason: "model_error", message: errorMessage(error) };
      await emit({
        type: "system",
        level: "error",
        text: `Agent loop failed: ${errorMessage(error)}`,
      });
    }

    let costUsd: number | null = 0;
    for (const [model, usage] of runUsageByModel) {
      const cost = estimateCostUsd(model, usage);
      if (cost === null) costUsd = null;
      else if (costUsd !== null) costUsd += cost;
    }

    return {
      terminal,
      finalText,
      turns,
      usage: runUsage,
      costUsd,
      sessionId: this.session.id,
      model: this.model,
    };
  }

  /** Manually compact the current conversation (used by /compact and tests). */
  async compactNow(
    instructions?: string,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<CompactResult> {
    if (this.session.history.length === 0) {
      throw new Error("Nothing to compact: the conversation is empty.");
    }
    const result = await this.compactImpl({
      messages: [...this.session.history],
      model: this.model,
      maxTokens: this.maxTokens,
      signal,
      contextWindow: this.contextWindow,
      callModel: this.callModel,
      instructions,
      // Manual /compact replaces the conversation with the summary; auto and
      // reactive compaction keep a recent tail instead.
      keepRecentTokens: 0,
    });
    await this.session.appendCompact(result.messages, {
      summary: result.summary,
      preTokens: result.preTokens,
      postTokens: result.postTokens,
    });
    await this.session.appendUsage(result.usage, result.model);
    this.lastContextTokens = null;
    return result;
  }

  /** Clear the conversation and start a fresh session file. */
  async clear(): Promise<void> {
    this.session = await SessionStore.create({
      cwd: this.cwd,
      model: this.model,
      configDir: this.configDir,
    });
    this.fileState.clear();
    this.lastContextTokens = null;
  }
}
