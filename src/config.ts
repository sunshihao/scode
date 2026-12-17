import { parseArgs } from "node:util";
import { parseRule, parseRuleList } from "./permissions.ts";
import { DEFAULT_MODEL } from "./models.ts";
import { isPermissionMode, PERMISSION_MODES, type PermissionMode } from "./types.ts";
import type { AnthropicClientOptions } from "./api/client.ts";

export const VERSION = "0.1.0";
export const DEFAULT_MAX_TOKENS = 64_000;
export const DEFAULT_MAX_TURNS = 50;

export const HELP_TEXT = `ccpri ${VERSION} — a minimal Claude Code-style terminal coding agent

USAGE
  ccpri                         Start an interactive session
  ccpri -p "<prompt>"           Run one prompt and print the answer
  cat file | ccpri -p "<ask>"   Include piped stdin as context
  ccpri --continue              Resume the most recent session for this directory
  ccpri --resume <id|path>      Resume a specific session

OPTIONS
  -p, --print <prompt>          Non-interactive mode; print the final answer
  -m, --model <model>           Model ID (default: $CCPRI_MODEL, $ANTHROPIC_MODEL, or ${DEFAULT_MODEL})
      --fallback-model <model>  Model to use when the primary model is overloaded (HTTP 529/503/502)
      --permission-mode <mode>  default | acceptEdits | plan | bypassPermissions
      --dangerously-skip-permissions
                                Alias for --permission-mode bypassPermissions
      --allowedTools <rules>    Allow rules, e.g. "Read,Glob,Bash(git status:*)"
      --disallowedTools <rules> Deny rules, e.g. "Bash(rm:*)"
      --max-turns <n>           Max model requests per user turn (default ${DEFAULT_MAX_TURNS}; 0 = unlimited)
      --max-tokens <n>          Max output tokens per model response (default ${DEFAULT_MAX_TOKENS})
      --context-window <n>      Override the model context window (auto-detected when omitted)
      --no-auto-compact         Disable auto-compaction before requests
      --no-prompt-cache         Disable top-level cache_control on requests
  -c, --continue                Resume the latest session for the current directory
  -r, --resume <id|path>        Resume a session by id or .jsonl path
      --output-format <format>  Print mode output: text (default) or json
      --system-prompt <text>    Replace the default agent system prompt
      --append-system-prompt <text>
                                Append text to the system prompt
      --config-dir <dir>        Directory for session transcripts (default ~/.ccpri)
      --verbose                 In print mode, show tool activity on stderr
  -v, --version                 Print version
  -h, --help                    Show this help

ENVIRONMENT
  ANTHROPIC_API_KEY             API key (or ANTHROPIC_AUTH_TOKEN for bearer auth)
  ANTHROPIC_AUTH_TOKEN          Bearer token, if not using an API key
  ANTHROPIC_BASE_URL            Override the Anthropic API base URL
  CCPRI_API_KEY, CCPRI_AUTH_TOKEN, CCPRI_BASE_URL
                                ccpri-specific alternatives to the ANTHROPIC_* variables
  CCPRI_MODEL, ANTHROPIC_MODEL  Default model
  CCPRI_FALLBACK_MODEL          Fallback model
  CCPRI_PERMISSION_MODE         Default permission mode
  CCPRI_ALLOWED_TOOLS           Default allow rules (same syntax as --allowedTools)
  CCPRI_DISALLOWED_TOOLS        Default deny rules
  CCPRI_MAX_TOKENS              Default max output tokens
  CCPRI_MAX_TURNS               Default max requests per turn
  CCPRI_CONTEXT_WINDOW          Default context window override
  CCPRI_AUTO_COMPACT            Set to 0/false to disable auto-compaction
  CCPRI_PROMPT_CACHING          Set to 0/false to disable prompt caching
  CCPRI_OUTPUT_FORMAT           Default print-mode output format: text or json
  CCPRI_CONFIG_DIR              Session directory (default ~/.ccpri)

TOOLS
  Read, Write, Edit, Glob, Grep, Bash. Read/Glob/Grep are read-only and may run in
  parallel; Write/Edit/Bash need approval in the default mode. Permission rules use
  Tool or Tool(subject) syntax; Bash prefix rules look like Bash(npm test:*).

EXAMPLES
  ccpri -p "Summarize the architecture of this repo"
  ccpri -p "Fix the failing test" --permission-mode acceptEdits
  ccpri --allowedTools "Read,Glob,Grep,Bash(git status:*)" -p "What changed?"
  ccpri --resume 3f2a... --continue
`;

export type OutputFormat = "text" | "json";

export type ResumeSpec =
  | { mode: "latest" }
  | { mode: "id"; id: string }
  | undefined;

export type RunConfig = {
  cwd: string;
  model: string;
  fallbackModel?: string;
  permissionMode: PermissionMode;
  allowRules: string[];
  denyRules: string[];
  /** undefined = unlimited */
  maxTurns?: number;
  maxTokens: number;
  /** undefined = auto-detect from model */
  contextWindow?: number;
  autoCompact: boolean;
  promptCaching: boolean;
  resume: ResumeSpec;
  outputFormat: OutputFormat;
  verbose: boolean;
  configDir?: string;
  customSystemPrompt?: string;
  appendSystemPrompt?: string;
  clientOptions: AnthropicClientOptions;
};

export type CliResult =
  | { action: "help" }
  | { action: "version" }
  | { action: "run"; prompt?: string; config: RunConfig };

export class CliError extends Error {}

type ParseValues = {
  [key: string]: string | boolean | (string | boolean)[] | undefined;
};

function stringValue(values: ParseValues, key: string): string | undefined {
  const v = values[key];
  if (v === undefined) return undefined;
  if (typeof v === "string") return v;
  if (typeof v === "boolean") throw new CliError(`Option --${key} requires a value.`);
  throw new CliError(`Option --${key} may only be specified once.`);
}

function boolValue(values: ParseValues, key: string): boolean {
  return values[key] === true;
}

function multiStringValue(values: ParseValues, keys: string[]): string[] {
  const out: string[] = [];
  for (const key of keys) {
    const v = values[key];
    if (v === undefined) continue;
    const list = Array.isArray(v) ? v : [v];
    for (const item of list) {
      if (typeof item === "string") out.push(item);
    }
  }
  return out;
}

function parseIntegerOption(name: string, raw: string, min: number): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new CliError(`${name} must be a non-negative integer, got "${raw}".`);
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new CliError(`${name} must be >= ${min}, got "${raw}".`);
  }
  return value;
}

function envFlag(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value.trim() === "") return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  return defaultValue;
}

function validateRules(name: string, rawRules: string[]): string[] {
  const parsed = parseRuleList(rawRules.join(","));
  const out: string[] = [];
  for (const rule of parsed) {
    if (!parseRule(rule)) {
      throw new CliError(
        `Invalid ${name} rule "${rule}". Expected Tool or Tool(subject), e.g. Read or Bash(git status:*).`,
      );
    }
    if (!out.includes(rule)) out.push(rule);
  }
  return out;
}

export function parseCli(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): CliResult {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        print: { type: "string", short: "p" },
        model: { type: "string", short: "m" },
        "fallback-model": { type: "string" },
        "permission-mode": { type: "string" },
        "dangerously-skip-permissions": { type: "boolean" },
        allowedTools: { type: "string", multiple: true },
        "allowed-tools": { type: "string", multiple: true },
        disallowedTools: { type: "string", multiple: true },
        "disallowed-tools": { type: "string", multiple: true },
        "max-turns": { type: "string" },
        "max-tokens": { type: "string" },
        "context-window": { type: "string" },
        "no-auto-compact": { type: "boolean" },
        "no-prompt-cache": { type: "boolean" },
        continue: { type: "boolean", short: "c" },
        resume: { type: "string", short: "r" },
        "output-format": { type: "string" },
        verbose: { type: "boolean" },
        "system-prompt": { type: "string" },
        "append-system-prompt": { type: "string" },
        "config-dir": { type: "string" },
        version: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    throw new CliError(error instanceof Error ? error.message : String(error));
  }
  const values = parsed.values as ParseValues;
  if (boolValue(values, "help")) return { action: "help" };
  if (boolValue(values, "version")) return { action: "version" };

  const printRaw = stringValue(values, "print");
  const positionals = parsed.positionals;
  let prompt: string | undefined;
  if (printRaw !== undefined && positionals.length > 0) {
    prompt = `${printRaw} ${positionals.join(" ")}`.trim();
  } else if (printRaw !== undefined) {
    prompt = printRaw;
  } else if (positionals.length > 0) {
    prompt = positionals.join(" ");
  }
  if (prompt !== undefined && prompt.trim() === "") prompt = undefined;

  const model =
    stringValue(values, "model")?.trim() ||
    env.CCPRI_MODEL?.trim() ||
    env.ANTHROPIC_MODEL?.trim() ||
    DEFAULT_MODEL;
  const fallbackModel =
    stringValue(values, "fallback-model")?.trim() ||
    env.CCPRI_FALLBACK_MODEL?.trim() ||
    undefined;

  let permissionMode: PermissionMode;
  const rawMode = stringValue(values, "permission-mode") ?? env.CCPRI_PERMISSION_MODE;
  if (rawMode !== undefined && rawMode.trim() !== "") {
    const candidate = rawMode.trim();
    if (!isPermissionMode(candidate)) {
      throw new CliError(
        `Invalid permission mode "${rawMode}". Expected one of: ${PERMISSION_MODES.join(", ")}.`,
      );
    }
    permissionMode = candidate;
  } else {
    permissionMode = "default";
  }
  if (boolValue(values, "dangerously-skip-permissions")) {
    permissionMode = "bypassPermissions";
  }

  const allowedRaw = [
    ...multiStringValue(values, ["allowedTools", "allowed-tools"]),
    ...(env.CCPRI_ALLOWED_TOOLS ? [env.CCPRI_ALLOWED_TOOLS] : []),
  ];
  const denyRaw = [
    ...multiStringValue(values, ["disallowedTools", "disallowed-tools"]),
    ...(env.CCPRI_DISALLOWED_TOOLS ? [env.CCPRI_DISALLOWED_TOOLS] : []),
  ];
  const allowRules = validateRules("allow", allowedRaw);
  const denyRules = validateRules("deny", denyRaw);

  const rawMaxTurns =
    stringValue(values, "max-turns") ?? env.CCPRI_MAX_TURNS ?? String(DEFAULT_MAX_TURNS);
  const maxTurnsValue = parseIntegerOption("--max-turns", rawMaxTurns, 0);
  const maxTurns = maxTurnsValue === 0 ? undefined : maxTurnsValue;

  const rawMaxTokens =
    stringValue(values, "max-tokens") ?? env.CCPRI_MAX_TOKENS ?? String(DEFAULT_MAX_TOKENS);
  const maxTokens = parseIntegerOption("--max-tokens", rawMaxTokens, 1);
  if (maxTokens > 128_000) {
    throw new CliError("--max-tokens must be <= 128000.");
  }

  const rawContextWindow =
    stringValue(values, "context-window") ?? env.CCPRI_CONTEXT_WINDOW;
  const contextWindow =
    rawContextWindow !== undefined && rawContextWindow.trim() !== ""
      ? parseIntegerOption("--context-window", rawContextWindow, 1000)
      : undefined;

  let autoCompact = envFlag(env.CCPRI_AUTO_COMPACT, true);
  if (boolValue(values, "no-auto-compact")) autoCompact = false;

  let promptCaching = envFlag(env.CCPRI_PROMPT_CACHING, true);
  if (boolValue(values, "no-prompt-cache")) promptCaching = false;

  const resumeId = stringValue(values, "resume");
  const continueFlag = boolValue(values, "continue");
  if (resumeId !== undefined && continueFlag) {
    throw new CliError("Cannot use --resume and --continue together.");
  }
  const resume: ResumeSpec =
    resumeId !== undefined
      ? { mode: "id", id: resumeId }
      : continueFlag
        ? { mode: "latest" }
        : undefined;

  const rawOutputFormat =
    stringValue(values, "output-format") ?? env.CCPRI_OUTPUT_FORMAT ?? "text";
  if (rawOutputFormat !== "text" && rawOutputFormat !== "json") {
    throw new CliError(
      `Invalid output format "${rawOutputFormat}". Expected "text" or "json".`,
    );
  }

  const configDir =
    stringValue(values, "config-dir")?.trim() ||
    env.CCPRI_CONFIG_DIR?.trim() ||
    undefined;

  const clientOptions: AnthropicClientOptions = {};
  if (env.CCPRI_API_KEY?.trim()) clientOptions.apiKey = env.CCPRI_API_KEY.trim();
  if (env.CCPRI_AUTH_TOKEN?.trim()) clientOptions.authToken = env.CCPRI_AUTH_TOKEN.trim();
  if (env.CCPRI_BASE_URL?.trim()) clientOptions.baseURL = env.CCPRI_BASE_URL.trim();

  return {
    action: "run",
    prompt,
    config: {
      cwd,
      model,
      fallbackModel,
      permissionMode,
      allowRules,
      denyRules,
      maxTurns,
      maxTokens,
      contextWindow,
      autoCompact,
      promptCaching,
      resume,
      outputFormat: rawOutputFormat,
      verbose: boolValue(values, "verbose"),
      configDir,
      customSystemPrompt: stringValue(values, "system-prompt"),
      appendSystemPrompt: stringValue(values, "append-system-prompt"),
      clientOptions,
    },
  };
}
