import Anthropic from "@anthropic-ai/sdk";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { CallModel, ModelRequest, ModelStreamEvent } from "../src/api/model.ts";
import type { ApiMessage, Usage } from "../src/types.ts";
import { EMPTY_USAGE } from "../src/types.ts";

export async function makeTempDir(prefix = "ccpri-test-"): Promise<{
  dir: string;
  cleanup: () => Promise<void>;
}> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup: async () => {
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

export async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, "utf8");
  }
}

export function sdkUsage(input = 12, output = 6): Anthropic.Usage {
  return {
    input_tokens: input,
    output_tokens: output,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  } as unknown as Anthropic.Usage;
}

export function usageOf(
  input: number,
  output: number,
  cacheCreation = 0,
  cacheRead = 0,
): Usage {
  return {
    inputTokens: input,
    outputTokens: output,
    cacheCreationInputTokens: cacheCreation,
    cacheReadInputTokens: cacheRead,
  };
}

export function makeAssistantMessage(options: {
  content: unknown[];
  stopReason?: string | null;
  usage?: Anthropic.Usage;
  model?: string;
  id?: string;
}): ApiMessage {
  return {
    id: options.id ?? "msg_test",
    type: "message",
    role: "assistant",
    model: options.model ?? "test-model",
    content: options.content,
    stop_reason: options.stopReason ?? null,
    stop_sequence: null,
    usage: options.usage ?? sdkUsage(),
  } as unknown as ApiMessage;
}

export function toolUseBlock(
  id: string,
  name: string,
  input: Record<string, unknown>,
): { type: "tool_use"; id: string; name: string; input: Record<string, unknown> } {
  return { type: "tool_use", id, name, input };
}

export type ScriptStep = {
  /** Text streamed as text_delta before the final message is returned. */
  text?: string;
  /** Explicit content blocks; defaults to one text block using `text`. */
  content?: unknown[];
  stopReason?: string | null;
  usage?: Partial<Usage>;
  model?: string;
  /** If set, throw this after optionally streaming `textBeforeError`. */
  error?: unknown;
  textBeforeError?: string;
  /** Delay before returning, useful for abort/concurrency tests. */
  waitMs?: number;
  /** Custom work executed with the request (e.g. wait for abort). */
  beforeReturn?: (request: ModelRequest) => Promise<void>;
};

export function scriptedCallModel(steps: ScriptStep[]): {
  callModel: CallModel;
  requests: ModelRequest[];
} {
  const requests: ModelRequest[] = [];
  const callModel: CallModel = async function* (request) {
    requests.push(request);
    const index = requests.length - 1;
    const step = steps[index];
    if (!step) {
      throw new Error(`No scripted response for model request #${requests.length}`);
    }
    if (step.beforeReturn) await step.beforeReturn(request);
    if (step.waitMs) await new Promise((resolve) => setTimeout(resolve, step.waitMs));
    if (step.textBeforeError) {
      yield { type: "text_delta", text: step.textBeforeError } satisfies ModelStreamEvent;
    }
    if (step.error !== undefined) throw step.error;
    if (step.text && step.text !== "") {
      yield { type: "text_delta", text: step.text } satisfies ModelStreamEvent;
    }
    const content = step.content ?? [{ type: "text", text: step.text ?? "" }];
    const hasToolUse = content.some(
      (block) =>
        typeof block === "object" &&
        block !== null &&
        (block as { type?: string }).type === "tool_use",
    );
    const usage: Usage = { ...EMPTY_USAGE, ...(step.usage ?? {}) };
    return makeAssistantMessage({
      content,
      stopReason: step.stopReason !== undefined ? step.stopReason : hasToolUse ? "tool_use" : "end_turn",
      usage: {
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        cache_creation_input_tokens: usage.cacheCreationInputTokens,
        cache_read_input_tokens: usage.cacheReadInputTokens,
      } as unknown as Anthropic.Usage,
      model: step.model ?? request.model,
    });
  };
  return { callModel, requests };
}

export function apiError(status: number, type: string, message = "test error"): Anthropic.APIError {
  return new Anthropic.APIError(
    status,
    { type: "error", error: { type, message } },
    message,
    new Headers(),
  );
}

export function badRequestError(message: string): Anthropic.BadRequestError {
  return new Anthropic.BadRequestError(
    400,
    { type: "error", error: { type: "invalid_request_error", message } },
    message,
    new Headers(),
  );
}
