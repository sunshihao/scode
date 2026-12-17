import { AgentSession } from "./agent.ts";
import {
  CliError,
  HELP_TEXT,
  parseCli,
  VERSION,
  type RunConfig,
} from "./config.ts";
import { createColors, stderrSupportsColor } from "./ui/ansi.ts";
import { PrintRenderer } from "./ui/renderer.ts";
import { runRepl } from "./ui/repl.ts";
import { PermissionManager } from "./permissions.ts";
import { SessionStore } from "./session.ts";
import type { CanUseTool, QueryEvent, Terminal } from "./types.ts";
import type { RunSummary } from "./agent.ts";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function exitCodeFor(terminal: Terminal): number {
  switch (terminal.reason) {
    case "completed":
      return 0;
    case "aborted_streaming":
    case "aborted_tools":
      return 130;
    default:
      return 1;
  }
}

function nonInteractiveCanUseTool(): CanUseTool {
  return async (request) => ({
    behavior: "deny",
    message:
      `Permission required for ${request.toolName} (${request.message}), but ccpri is ` +
      `running non-interactively. Add an allow rule such as --allowedTools "${request.rule}" ` +
      `or use --permission-mode acceptEdits (file edits only) / bypassPermissions.`,
  });
}

function buildAgentOptions(config: RunConfig, permissionManager: PermissionManager) {
  return {
    cwd: config.cwd,
    model: config.model,
    fallbackModel: config.fallbackModel,
    maxTokens: config.maxTokens,
    maxTurns: config.maxTurns,
    contextWindow: config.contextWindow,
    autoCompact: config.autoCompact,
    promptCaching: config.promptCaching,
    permissionManager,
    configDir: config.configDir,
    clientOptions: config.clientOptions,
    customSystemPrompt: config.customSystemPrompt,
    appendSystemPrompt: config.appendSystemPrompt,
  };
}

async function runPrintMode(params: {
  agent: AgentSession;
  prompt: string;
  config: RunConfig;
}): Promise<number> {
  const { agent, prompt, config } = params;
  const controller = new AbortController();
  const onSigint = (): void => controller.abort("interrupt");
  process.on("SIGINT", onSigint);

  if (config.outputFormat === "json") {
    const systemMessages: Array<{ level: string; text: string }> = [];
    let summary: RunSummary;
    try {
      summary = await agent.send(prompt, {
        signal: controller.signal,
        canUseTool: nonInteractiveCanUseTool(),
        onEvent: (event: QueryEvent) => {
          if (event.type === "system") {
            systemMessages.push({ level: event.level, text: event.text });
          }
        },
      });
    } finally {
      process.off("SIGINT", onSigint);
    }
    const payload = {
      type: "result",
      subtype: summary.terminal.reason === "completed" ? "success" : "error",
      result: summary.finalText,
      session_id: summary.sessionId,
      model: summary.model,
      num_turns: summary.turns,
      usage: {
        input_tokens: summary.usage.inputTokens,
        output_tokens: summary.usage.outputTokens,
        cache_creation_input_tokens: summary.usage.cacheCreationInputTokens,
        cache_read_input_tokens: summary.usage.cacheReadInputTokens,
      },
      total_cost_usd: summary.costUsd,
      terminal: summary.terminal,
      system_messages: systemMessages,
    };
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    return exitCodeFor(summary.terminal);
  }

  const renderer = new PrintRenderer({ verbose: config.verbose });
  let summary: RunSummary;
  try {
    summary = await agent.send(prompt, {
      signal: controller.signal,
      canUseTool: nonInteractiveCanUseTool(),
      onEvent: (event) => renderer.handleEvent(event),
    });
  } finally {
    process.off("SIGINT", onSigint);
    renderer.finish();
  }
  if (
    summary.terminal.reason === "aborted_streaming" ||
    summary.terminal.reason === "aborted_tools"
  ) {
    process.stderr.write("ccpri: interrupted\n");
  }
  return exitCodeFor(summary.terminal);
}

export async function runCli(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<number> {
  const parsed = parseCli(argv, env, cwd);
  if (parsed.action === "help") {
    process.stdout.write(HELP_TEXT + "\n");
    return 0;
  }
  if (parsed.action === "version") {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const config = parsed.config;
  let prompt = parsed.prompt;

  const stdinIsTty = Boolean(process.stdin.isTTY);
  let stdinText = "";
  if (!stdinIsTty) {
    stdinText = await readStdin();
  }

  if (prompt === undefined) {
    if (!stdinIsTty) prompt = stdinText;
  } else if (stdinText.trim() !== "") {
    prompt = `${prompt}\n\n<stdin>\n${stdinText}\n</stdin>`;
  }

  const interactive = prompt === undefined && stdinIsTty;

  const permissionManager = new PermissionManager({
    mode: config.permissionMode,
    allowRules: config.allowRules,
    denyRules: config.denyRules,
  });

  let sessionStore: SessionStore | undefined;
  let resumedMessages: number | undefined;
  if (config.resume) {
    try {
      sessionStore =
        config.resume.mode === "latest"
          ? await SessionStore.latest(config.cwd, { configDir: config.configDir })
          : await SessionStore.load(config.cwd, config.resume.id, {
              configDir: config.configDir,
            });
      resumedMessages = sessionStore.history.length;
    } catch (error) {
      const colors = createColors(stderrSupportsColor());
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${colors.red("ccpri:")} ${message}\n`);
      return 1;
    }
  }

  const agent = await AgentSession.create({
    ...buildAgentOptions(config, permissionManager),
    sessionStore,
  });

  if (interactive) {
    await runRepl({ agent, resumedMessages });
    return 0;
  }

  if (prompt === undefined || prompt.trim() === "") {
    throw new CliError(
      "No prompt provided. Use `ccpri -p \"<prompt>\"` or pass a prompt as an argument.",
    );
  }
  return runPrintMode({ agent, prompt, config });
}
