import Anthropic from "@anthropic-ai/sdk";
import type { CallModel, ModelRequest, ModelStreamEvent } from "./model.ts";
import type { ApiMessage } from "../types.ts";

export type AnthropicClientOptions = {
  apiKey?: string;
  authToken?: string;
  baseURL?: string;
  maxRetries?: number;
  timeoutMs?: number;
};

/**
 * Thin wrapper around the official Anthropic SDK. The SDK owns transport,
 * streaming accumulation, retries and typed errors; this class only adapts
 * `messages.stream()` to the async-generator contract query() consumes.
 */
export class AnthropicModelClient {
  private readonly client: Anthropic;

  constructor(options: AnthropicClientOptions = {}) {
    this.client = new Anthropic({
      apiKey: options.apiKey,
      authToken: options.authToken,
      baseURL: options.baseURL,
      maxRetries: options.maxRetries ?? 2,
      timeout: options.timeoutMs ?? 10 * 60 * 1000,
    });
  }

  readonly callModel: CallModel = async function* (
    this: AnthropicModelClient,
    request: ModelRequest,
  ): AsyncGenerator<ModelStreamEvent, ApiMessage, void> {
    const stream = this.client.messages.stream(
      {
        model: request.model,
        max_tokens: request.maxTokens,
        ...(request.system !== "" ? { system: request.system } : {}),
        messages: request.messages,
        ...(request.tools.length > 0 ? { tools: request.tools } : {}),
        ...(request.promptCaching !== false
          ? { cache_control: { type: "ephemeral" as const } }
          : {}),
      },
      { signal: request.signal },
    );
    for await (const event of stream) {
      if (
        event.type === "content_block_delta" &&
        event.delta.type === "text_delta"
      ) {
        yield { type: "text_delta", text: event.delta.text };
      }
    }
    return await stream.finalMessage();
  }.bind(this);
}
