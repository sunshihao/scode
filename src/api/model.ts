import type { ApiMessage, ApiTool, MessageParam } from "../types.ts";

export type ModelPurpose = "main" | "compact";

export type ModelRequest = {
  model: string;
  system: string;
  messages: MessageParam[];
  tools: ApiTool[];
  maxTokens: number;
  signal: AbortSignal;
  purpose: ModelPurpose;
  /** Attach a top-level cache_control breakpoint (default true). */
  promptCaching?: boolean;
};

export type ModelStreamEvent = { type: "text_delta"; text: string };

/** Streams text deltas and returns the complete assistant message. */
export type CallModel = (
  request: ModelRequest,
) => AsyncGenerator<ModelStreamEvent, ApiMessage, void>;
