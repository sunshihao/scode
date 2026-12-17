import { spawn } from "node:child_process";
import { errorMessage } from "../paths.ts";
import { buildTool } from "./types.ts";
import type { ToolContext, ToolResult } from "./types.ts";

type BashInput = {
  command: string;
  timeout?: number;
  description?: string;
};

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

type ShellResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  spawnError?: string;
};

function killProcessGroup(child: ReturnType<typeof spawn>, sig: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, sig);
    else child.kill(sig);
  } catch {
    try {
      child.kill(sig);
    } catch {
      // process already gone
    }
  }
}

function runShell(command: string, cwd: string, timeoutMs: number, signal: AbortSignal): Promise<ShellResult> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve({
        stdout: "",
        stderr: "",
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: true,
        truncated: false,
      });
      return;
    }
    const shell = process.env.CCPRI_SHELL || "/bin/bash";
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(shell, ["-c", command], {
        cwd,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (error) {
      resolve({
        stdout: "",
        stderr: "",
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: false,
        truncated: false,
        spawnError: errorMessage(error),
      });
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let capturedBytes = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let hardKillTimer: NodeJS.Timeout | undefined;

    const append = (chunks: Buffer[], chunk: Buffer): void => {
      const remaining = MAX_OUTPUT_BYTES - capturedBytes;
      if (remaining <= 0) {
        truncated = true;
        return;
      }
      if (chunk.length > remaining) {
        chunk = chunk.subarray(0, remaining);
        truncated = true;
      }
      capturedBytes += chunk.length;
      if (chunk.length > 0) chunks.push(chunk);
    };

    child.stdout?.on("data", (chunk: Buffer) => append(stdoutChunks, chunk));
    child.stderr?.on("data", (chunk: Buffer) => append(stderrChunks, chunk));

    const terminate = (): void => {
      killProcessGroup(child, "SIGTERM");
      hardKillTimer = setTimeout(() => {
        killProcessGroup(child, "SIGKILL");
      }, 1000);
      hardKillTimer.unref?.();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    timer.unref?.();

    const onAbort = (): void => {
      aborted = true;
      terminate();
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const finish = (
      exitCode: number | null,
      termSignal: NodeJS.Signals | null,
      spawnError?: string,
    ): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      signal.removeEventListener("abort", onAbort);
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode,
        signal: termSignal,
        timedOut,
        aborted,
        truncated,
        spawnError,
      });
    };

    child.on("error", (error) => finish(null, null, errorMessage(error)));
    child.on("close", (code, termSignal) => finish(code, termSignal));
  });
}

function formatShellOutput(result: ShellResult, timeoutMs: number): { content: string; isError: boolean; display: string } {
  const sections: string[] = [];
  const stdout = result.stdout.replace(/\s+$/, "");
  const stderr = result.stderr.replace(/\s+$/, "");
  if (stdout !== "") sections.push(stdout);
  if (stderr !== "") sections.push(stderr);
  if (result.spawnError) sections.push(`Failed to start shell: ${result.spawnError}`);
  if (result.timedOut) sections.push(`Command timed out after ${timeoutMs}ms`);
  if (result.aborted) sections.push("Command was interrupted");
  if (result.truncated) sections.push("... [output truncated]");
  if (result.exitCode !== null && result.exitCode !== 0) {
    sections.push(`Exit code ${result.exitCode}`);
  } else if (result.signal && !result.aborted && !result.timedOut) {
    sections.push(`Command terminated by signal ${result.signal}`);
  }
  const isError =
    Boolean(result.spawnError) ||
    result.timedOut ||
    result.aborted ||
    (result.exitCode !== null && result.exitCode !== 0) ||
    (result.signal !== null && !result.aborted && !result.timedOut);
  const content = sections.length > 0 ? sections.join("\n") : "(no output)";
  return { content, isError, display: content };
}

function oneLine(command: string): string {
  return command.replace(/\s+/g, " ").trim();
}

export const BashTool = buildTool<BashInput>({
  name: "Bash",
  description:
    "Execute a shell command in the working directory and return its combined stdout/stderr and exit code. " +
    "The command runs non-interactively (no stdin). Use timeout (milliseconds, default 120000, max 600000) for long commands. " +
    "Prefer Read, Glob, Grep, Edit and Write over shell equivalents (cat, find, grep, sed) for filesystem work. " +
    "Quote paths with spaces; do not run interactive commands; do not commit or push unless the user asks.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", minLength: 1, description: "The shell command to execute." },
      timeout: {
        type: "integer",
        minimum: 100,
        maximum: MAX_TIMEOUT_MS,
        description: "Timeout in milliseconds (default 120000, max 600000).",
      },
      description: { type: "string", description: "Short description of what the command does." },
    },
    required: ["command"],
    additionalProperties: false,
  },
  readOnly: false,
  destructive: true,
  summary(input) {
    return oneLine(input.command).slice(0, 100);
  },
  checkPermissions(input, ctx) {
    if (ctx.permissionMode === "plan") {
      return { behavior: "deny", message: "Plan mode: shell commands are disabled. Use read-only tools." };
    }
    return { behavior: "ask", message: `Run command: ${oneLine(input.command)}` };
  },
  permissionSubject(input) {
    return oneLine(input.command);
  },
  permissionMessage(input) {
    return `Run command: ${oneLine(input.command)}`;
  },
  async call(input, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return { content: "Command was interrupted", isError: true };
    }
    const timeoutMs = Math.min(input.timeout ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
    const result = await runShell(input.command, ctx.cwd, timeoutMs, ctx.signal);
    const formatted = formatShellOutput(result, timeoutMs);
    return {
      content: formatted.content,
      isError: formatted.isError,
      display: formatted.display,
    };
  },
});
