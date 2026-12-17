import { createInterface } from "node:readline/promises";
import type { Interface } from "node:readline/promises";
import type { AgentSession, RunSummary } from "../agent.ts";
import {
  isPermissionMode,
  PERMISSION_MODES,
  TERMINAL_REASON_TEXT,
  type CanUseTool,
  type PermissionDecision,
} from "../types.ts";
import { TerminalRenderer } from "./renderer.ts";

const HELP_COMMANDS: ReadonlyArray<readonly [string, string]> = [
  ["/help", "Show available commands"],
  ["/compact [focus]", "Summarize the conversation to free context"],
  ["/context", "Show estimated context usage"],
  ["/cost", "Show session tokens and estimated cost"],
  ["/model [name]", "Show or switch the model"],
  ["/permissions [mode]", "Show or change permission mode (default, acceptEdits, plan, bypassPermissions)"],
  ["/clear", "Clear the conversation and start a new session"],
  ["/session", "Show session id, file path, and message count"],
  ["/exit, /quit", "Exit ccpri"],
];

function createApproval(
  rl: Interface,
  renderer: TerminalRenderer,
  signal: AbortSignal,
): CanUseTool {
  return (request) =>
    new Promise<PermissionDecision>((resolve) => {
      if (signal.aborted) {
        resolve({ behavior: "deny", message: "Interrupted by user." });
        return;
      }
      let settled = false;
      function finish(decision: PermissionDecision): void {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        rl.off("close", onClose);
        resolve(decision);
      }
      function onAbort(): void {
        finish({ behavior: "deny", message: "Interrupted by user." });
        try {
          rl.write("\n");
        } catch {
          // prompt already closed
        }
      }
      function onClose(): void {
        finish({ behavior: "deny", message: "Permission prompt closed." });
      }
      signal.addEventListener("abort", onAbort, { once: true });
      rl.once("close", onClose);
      rl.question(renderer.formatPermissionPrompt(request))
        .then((answer) => {
          const normalized = answer.trim().toLowerCase();
          if (normalized === "a" || normalized === "always") {
            finish({ behavior: "allow", remember: true });
          } else if (normalized === "y" || normalized === "yes") {
            finish({ behavior: "allow" });
          } else if (normalized === "") {
            finish({
              behavior: "deny",
              message: `Permission denied (empty answer) for ${request.toolName}.`,
            });
          } else {
            finish({
              behavior: "deny",
              message: `Permission denied by user for ${request.toolName}.`,
            });
          }
        })
        .catch(() => {
          finish({ behavior: "deny", message: "Permission prompt closed." });
        });
    });
}

function formatNumber(n: number): string {
  return n.toLocaleString("en-US");
}

function formatCost(cost: number | null): string {
  return cost === null ? "unknown (no pricing for this model)" : `$${cost.toFixed(4)}`;
}

async function handleSlashCommand(
  input: string,
  agent: AgentSession,
  renderer: TerminalRenderer,
  setActiveController: (controller: AbortController | null) => void,
): Promise<"continue" | "exit"> {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(input);
  const name = (match?.[1] ?? "").toLowerCase();
  const args = (match?.[2] ?? "").trim();

  switch (name) {
    case "help": {
      renderer.println("Commands:");
      for (const [command, description] of HELP_COMMANDS) {
        renderer.println(`  ${command.padEnd(24)} ${description}`);
      }
      renderer.println("");
      renderer.printInfo(
        "Use --resume <id> or --continue when starting ccpri to resume a saved session.",
      );
      return "continue";
    }
    case "exit":
    case "quit":
      return "exit";
    case "clear": {
      await agent.clear();
      renderer.printInfo(`Conversation cleared. New session: ${agent.session.id}`);
      return "continue";
    }
    case "session": {
      renderer.println(`Session:  ${agent.session.id}`);
      renderer.println(`File:     ${agent.session.filePath}`);
      renderer.println(`Cwd:      ${agent.cwd}`);
      renderer.println(`Messages: ${agent.history.length}`);
      renderer.println(`Model:    ${agent.model}`);
      return "continue";
    }
    case "model": {
      if (args === "") {
        renderer.println(`Model: ${agent.model}`);
        if (agent.fallbackModel) renderer.println(`Fallback: ${agent.fallbackModel}`);
        renderer.println(`Context window: ${formatNumber(agent.contextWindow)} tokens`);
      } else {
        agent.model = args;
        renderer.printInfo(`Model set to ${agent.model} (context window ${formatNumber(agent.contextWindow)}).`);
      }
      return "continue";
    }
    case "permissions":
    case "permission": {
      if (args === "") {
        const allow = agent.permissionManager.listAllowRules();
        const deny = agent.permissionManager.listDenyRules();
        renderer.println(`Permission mode: ${agent.permissionManager.mode}`);
        renderer.println(`Allow rules: ${allow.length > 0 ? allow.join(", ") : "(none)"}`);
        renderer.println(`Deny rules:  ${deny.length > 0 ? deny.join(", ") : "(none)"}`);
        renderer.printInfo(`Modes: ${PERMISSION_MODES.join(", ")}. Use /permissions <mode> to change.`);
      } else {
        const next = args.split(/\s+/)[0] ?? "";
        if (!isPermissionMode(next)) {
          renderer.printError(
            `Unknown permission mode "${next}". Expected one of: ${PERMISSION_MODES.join(", ")}.`,
          );
          return "continue";
        }
        agent.permissionManager.mode = next;
        renderer.printInfo(`Permission mode set to ${next}.`);
      }
      return "continue";
    }
    case "cost": {
      const usage = agent.session.totalUsage();
      const cost = agent.session.totalCostUsd();
      renderer.println(`Session: ${agent.session.id}`);
      renderer.println(`Model:   ${agent.model}`);
      renderer.println(`Input tokens:        ${formatNumber(usage.inputTokens)}`);
      renderer.println(`Output tokens:       ${formatNumber(usage.outputTokens)}`);
      renderer.println(`Cache write tokens:  ${formatNumber(usage.cacheCreationInputTokens)}`);
      renderer.println(`Cache read tokens:   ${formatNumber(usage.cacheReadInputTokens)}`);
      renderer.println(`Estimated cost:      ${formatCost(cost)}`);
      return "continue";
    }
    case "context": {
      const estimated = agent.estimatedContextTokens();
      const window = agent.contextWindow;
      const threshold = Math.floor(window * 0.8);
      renderer.println(`Messages:              ${agent.history.length}`);
      renderer.println(`Estimated context:     ~${formatNumber(estimated)} tokens`);
      renderer.println(`Context window:        ${formatNumber(window)} tokens`);
      renderer.println(`Auto-compact threshold: ~${formatNumber(threshold)} tokens (${agent.autoCompact ? "enabled" : "disabled"})`);
      renderer.println(
        `Last response context: ${agent.lastContextTokens !== null ? formatNumber(agent.lastContextTokens) + " tokens" : "n/a"}`,
      );
      return "continue";
    }
    case "compact": {
      if (agent.history.length === 0) {
        renderer.printInfo("Nothing to compact: the conversation is empty.");
        return "continue";
      }
      const controller = new AbortController();
      setActiveController(controller);
      try {
        const result = await agent.compactNow(args === "" ? undefined : args, controller.signal);
        agent.lastContextTokens = null;
        renderer.println(
          `✻ Context compacted: ${formatNumber(result.preTokens)} → ${formatNumber(result.postTokens)} est. tokens ` +
            `(${result.messages.length} message(s) kept).`,
        );
        renderer.printInfo(`Usage: ${formatNumber(result.usage.inputTokens)} input, ${formatNumber(result.usage.outputTokens)} output tokens.`);
      } catch (error) {
        if (controller.signal.aborted) renderer.printInfo("Compaction interrupted.");
        else renderer.printError(`Compaction failed: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        setActiveController(null);
      }
      return "continue";
    }
    default:
      renderer.printError(`Unknown command /${name || "?"}. Type /help to list commands.`);
      return "continue";
  }
}

export async function runRepl(options: {
  agent: AgentSession;
  resumedMessages?: number;
}): Promise<void> {
  const { agent } = options;
  const renderer = new TerminalRenderer();
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
    historySize: 200,
  });

  renderer.printBanner({
    model: agent.model,
    cwd: agent.cwd,
    permissionMode: agent.permissionManager.mode,
    sessionId: agent.session.id,
    resumedMessages: options.resumedMessages,
  });
  for (const warning of agent.session.warnings) renderer.printWarning(warning);

  let activeController: AbortController | null = null;
  rl.on("SIGINT", () => {
    if (activeController) {
      activeController.abort("interrupt");
      return;
    }
    rl.close();
  });

  const setActiveController = (controller: AbortController | null): void => {
    activeController = controller;
  };

  // readline's question() promise may either reject or stay pending when the
  // interface closes (Ctrl+D, idle Ctrl+C), so race it against the close event.
  let rlClosed = false;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  rl.once("close", () => {
    rlClosed = true;
    resolveClosed();
  });
  async function ask(promptText: string): Promise<string | null> {
    if (rlClosed) return null;
    try {
      const outcome = await Promise.race([
        rl.question(promptText).then((text) => ({ kind: "answer" as const, text })),
        closed.then(() => ({ kind: "closed" as const })),
      ]);
      return outcome.kind === "answer" ? outcome.text : null;
    } catch {
      return null;
    }
  }

  try {
    while (true) {
      let raw = await ask(renderer.prompt());
      if (raw === null) break;
      while (raw.endsWith("\\")) {
        const next = await ask(renderer.colors.dim("... "));
        if (next === null) break;
        raw = raw.slice(0, -1) + "\n" + next;
      }
      const input = raw.trim();
      if (input === "") continue;

      if (input.startsWith("/")) {
        const action = await handleSlashCommand(input, agent, renderer, setActiveController);
        if (action === "exit") break;
        continue;
      }

      const controller = new AbortController();
      activeController = controller;
      const canUseTool = createApproval(rl, renderer, controller.signal);
      let summary: RunSummary | undefined;
      try {
        summary = await agent.send(input, {
          signal: controller.signal,
          canUseTool,
          onEvent: (event) => renderer.handleEvent(event),
        });
      } catch (error) {
        renderer.printError(error instanceof Error ? error.message : String(error));
      } finally {
        activeController = null;
        renderer.endTurn();
      }
      if (
        summary &&
        (summary.terminal.reason === "aborted_streaming" ||
          summary.terminal.reason === "aborted_tools")
      ) {
        renderer.printInterrupted();
      } else if (summary && summary.terminal.reason === "refusal") {
        renderer.printInfo(`Stopped: ${TERMINAL_REASON_TEXT[summary.terminal.reason]}.`);
      }
    }
  } finally {
    activeController = null;
    rl.close();
    renderer.println(renderer.colors.dim("Goodbye."));
  }
}
