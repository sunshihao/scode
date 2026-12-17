import type { Usage } from "./types.ts";

export type ModelInfo = {
  id: string;
  contextWindow: number;
  maxOutputTokens: number;
  /** USD per million input tokens. */
  inputPricePerMTok?: number;
  /** USD per million output tokens. */
  outputPricePerMTok?: number;
};

const ONE_MILLION = 1_000_000;
const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_OUTPUT = 64_000;

const MODELS: ModelInfo[] = [
  { id: "claude-fable-5-2", contextWindow: ONE_MILLION, maxOutputTokens: 128_000, inputPricePerMTok: 8, outputPricePerMTok: 40 },
  { id: "claude-fable-5-1", contextWindow: ONE_MILLION, maxOutputTokens: 128_000, inputPricePerMTok: 10, outputPricePerMTok: 50 },
  { id: "claude-fable-5", contextWindow: ONE_MILLION, maxOutputTokens: 128_000, inputPricePerMTok: 10, outputPricePerMTok: 50 },
  { id: "claude-mythos-5-2", contextWindow: ONE_MILLION, maxOutputTokens: 128_000, inputPricePerMTok: 8, outputPricePerMTok: 40 },
  { id: "claude-mythos-5-1", contextWindow: ONE_MILLION, maxOutputTokens: 128_000, inputPricePerMTok: 10, outputPricePerMTok: 50 },
  { id: "claude-opus-5-5", contextWindow: ONE_MILLION, maxOutputTokens: 128_000, inputPricePerMTok: 4, outputPricePerMTok: 20 },
  { id: "claude-opus-5", contextWindow: ONE_MILLION, maxOutputTokens: 128_000, inputPricePerMTok: 5, outputPricePerMTok: 25 },
  { id: "claude-opus-4-8", contextWindow: ONE_MILLION, maxOutputTokens: 128_000, inputPricePerMTok: 5, outputPricePerMTok: 25 },
  { id: "claude-opus-4-7", contextWindow: ONE_MILLION, maxOutputTokens: 128_000, inputPricePerMTok: 5, outputPricePerMTok: 25 },
  { id: "claude-opus-4-6", contextWindow: ONE_MILLION, maxOutputTokens: 128_000, inputPricePerMTok: 5, outputPricePerMTok: 25 },
  { id: "claude-sonnet-5-5", contextWindow: ONE_MILLION, maxOutputTokens: 128_000, inputPricePerMTok: 2, outputPricePerMTok: 10 },
  { id: "claude-sonnet-5", contextWindow: ONE_MILLION, maxOutputTokens: 128_000, inputPricePerMTok: 2, outputPricePerMTok: 10 },
  { id: "claude-sonnet-4-6", contextWindow: ONE_MILLION, maxOutputTokens: 128_000, inputPricePerMTok: 3, outputPricePerMTok: 15 },
  { id: "claude-haiku-5-5", contextWindow: ONE_MILLION, maxOutputTokens: 128_000, inputPricePerMTok: 0.1, outputPricePerMTok: 0.5 },
  { id: "claude-haiku-4-5", contextWindow: 200_000, maxOutputTokens: 64_000, inputPricePerMTok: 1, outputPricePerMTok: 5 },
];

export function findModelInfo(model: string): ModelInfo | undefined {
  const normalized = model.toLowerCase();
  return (
    MODELS.find((entry) => entry.id === normalized) ??
    MODELS.find((entry) => normalized.startsWith(entry.id + "-")) ??
    MODELS.find((entry) => normalized.startsWith(entry.id))
  );
}

export function contextWindowForModel(model: string): number {
  return findModelInfo(model)?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
}

export function maxOutputTokensForModel(model: string): number {
  return findModelInfo(model)?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT;
}

/**
 * Estimated USD cost. Cache writes are billed at 1.25x input; cache reads at
 * 0.1x input. Returns null when pricing for the model is unknown.
 */
export function estimateCostUsd(model: string, usage: Usage): number | null {
  const info = findModelInfo(model);
  if (
    !info ||
    info.inputPricePerMTok === undefined ||
    info.outputPricePerMTok === undefined
  ) {
    return null;
  }
  const inputRate = info.inputPricePerMTok;
  const outputRate = info.outputPricePerMTok;
  return (
    (usage.inputTokens * inputRate +
      usage.cacheCreationInputTokens * inputRate * 1.25 +
      usage.cacheReadInputTokens * inputRate * 0.1 +
      usage.outputTokens * outputRate) /
    ONE_MILLION
  );
}

export const DEFAULT_MODEL = "claude-opus-5-5";
