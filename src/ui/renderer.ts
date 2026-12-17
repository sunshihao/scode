import { findTool } from "../tools/registry.ts";
import type {
  PermissionRequest,
  QueryEvent,
  ToolResultBlockParam,
} from "../types.ts";
import type { Colors } from "./ansi.ts";
import { createColors, stdoutSupportsColor } from "./ansi.ts";

function extractTextParts(blocks: readonly unknown[]): string[] {
  const parts: string[] = [];
  for (const block of blocks) {
    if (
      typeof block === "object" &&
      block !== null &&
      "type" in block &&
      (block as { type?: unknown }).type === "text" &&
      "text" in block &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  return parts;
}

function isToolUseBlock(
  block: unknown,
): block is { type: "tool_use"; id: string; name: string; input: Record<string, unknown> } {
  return (
    typeof block === "object" &&
    block !== null &&
    "type" in block &&
    (block as { type?: unknown }).type === "tool_use" &&
    "id" in block &&
    "name" in block
  );
}

function isToolResultBlock(block: unknown): block is ToolResultBlockParam {
  return (
    typeof block === "object" &&
    block !== null &&
    "type" in block &&
    (block as { type?: unknown }).type === "tool_result" &&
    "tool_use_id" in block
  );
}

export function toolUseSummary(toolName: string, input: Record<string, unknown>): string {
  const tool = findTool(toolName);
  if (tool) {
    try {
      return (tool as unknown as { summary(i: Record<string, unknown>): string }).summary(input);
    } catch {
      // fall through to JSON summary
    }
  }
  try {
    const json = JSON.stringify(input);
    return json.length > 80 ? json.slice(0, 77) + "..." : json;
  } catch {
    return "";
  }
}

function truncateLine(line: string, max = 300): string {
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

export function formatToolResultSnippet(
  content: string,
  maxLines = 6,
): { lines: string[]; omitted: number } {
  const raw = content.replace(/\r/g, "").split("\n");
  while (raw.length > 0 && raw[raw.length - 1] === "") raw.pop();
  const effective = raw.length === 0 ? ["(no output)"] : raw;
  const lines = effective.slice(0, maxLines).map((line) => truncateLine(line));
  return { lines, omitted: Math.max(0, effective.length - maxLines) };
}

export type BannerInfo = {
  model: string;
  cwd: string;
  permissionMode: string;
  sessionId: string;
  resumedMessages?: number;
};

export class TerminalRenderer {
  readonly colors: Colors;
  private streamedText = "";
  private streamingBlock = false;
  private lineOpen = false;
  private responseStarted = false;
  private toolUses = new Map<string, { name: string; summary: string }>();
  private readonly out: NodeJS.WritableStream;

  constructor(out: NodeJS.WritableStream = process.stdout) {
    this.out = out;
    this.colors = createColors(stdoutSupportsColor());
  }

  private write(text: string): void {
    this.out.write(text);
  }

  private ensureResponseStart(): void {
    if (!this.responseStarted) {
      this.write("\n");
      this.responseStarted = true;
    }
  }

  private closeStreamingBlock(): void {
    if (!this.streamingBlock) return;
    if (this.lineOpen) this.write("\n");
    this.streamingBlock = false;
    this.lineOpen = false;
  }

  printBanner(info: BannerInfo): void {
    const c = this.colors;
    this.write("\n");
    this.write(`${c.bold("ccpri")} ${c.dim("— minimal Claude Code-style coding agent")}\n`);
    this.write(
      `${c.dim("model:")} ${info.model}  ${c.dim("cwd:")} ${info.cwd}  ${c.dim("mode:")} ${info.permissionMode}\n`,
    );
    this.write(`${c.dim("session:")} ${info.sessionId}\n`);
    if (info.resumedMessages && info.resumedMessages > 0) {
      this.write(`${c.dim(`Resumed session with ${info.resumedMessages} message(s).`)}\n`);
    }
    this.write(
      `${c.dim("Type /help for commands. Ctrl+C interrupts a running turn; Ctrl+D exits.")}\n\n`,
    );
  }

  prompt(): string {
    return this.colors.enabled ? `${this.colors.cyan(">")} ` : "> ";
  }

  formatPermissionPrompt(request: PermissionRequest): string {
    const c = this.colors;
    return (
      `\n${c.yellow("Permission required")} · ${c.bold(request.toolName)}\n` +
      `  ${request.message}\n` +
      `  ${c.dim(`Rule: ${request.rule}`)}\n` +
      `  Allow? ${c.bold("[y]es")} / ${c.bold("[n]o")} / ${c.bold("[a]lways")} (exact): `
    );
  }

  println(text = ""): void {
    this.write(`${text}\n`);
  }

  printInfo(text: string): void {
    this.write(`${this.colors.dim(text)}\n`);
  }

  printWarning(text: string): void {
    this.write(`${this.colors.yellow("⚠")} ${text}\n`);
  }

  printError(text: string): void {
    this.write(`${this.colors.red("✗")} ${text}\n`);
  }

  handleEvent(event: QueryEvent): void {
    const c = this.colors;
    switch (event.type) {
      case "stream_request_start":
        this.streamedText = "";
        this.streamingBlock = false;
        this.lineOpen = false;
        this.responseStarted = false;
        this.toolUses.clear();
        break;
      case "text_delta": {
        this.ensureResponseStart();
        if (!this.streamingBlock) {
          this.write(`${c.cyan("●")} `);
          this.streamingBlock = true;
          this.lineOpen = true;
        }
        this.streamedText += event.text;
        this.write(event.text);
        if (event.text.length > 0) {
          this.lineOpen = !event.text.endsWith("\n");
        }
        break;
      }
      case "message": {
        const message = event.message;
        if (message.role === "assistant") {
          const blocks = Array.isArray(message.content) ? message.content : [];
          const hadStreamedText = this.streamedText !== "";
          this.closeStreamingBlock();
          const textBlocks = extractTextParts(blocks);
          if (!hadStreamedText && textBlocks.length > 0) {
            const joined = textBlocks.join("\n");
            if (joined.trim() !== "") {
              this.ensureResponseStart();
              this.write(`${c.cyan("●")} ${joined}`);
              if (!joined.endsWith("\n")) this.write("\n");
            }
          }
          for (const block of blocks) {
            if (!isToolUseBlock(block)) continue;
            const input = (block.input ?? {}) as Record<string, unknown>;
            const summary = toolUseSummary(block.name, input);
            this.toolUses.set(block.id, { name: block.name, summary });
            this.ensureResponseStart();
            this.write(
              `${c.cyan("●")} ${c.bold(block.name)}${summary ? `(${summary})` : "()"}\n`,
            );
          }
          this.streamedText = "";
        } else {
          const blocks = Array.isArray(message.content) ? message.content : [];
          for (const block of blocks) {
            if (!isToolResultBlock(block)) continue;
            this.ensureResponseStart();
            this.closeStreamingBlock();
            const content =
              typeof block.content === "string"
                ? block.content
                : JSON.stringify(block.content ?? "");
            const isError = block.is_error === true;
            const { lines, omitted } = formatToolResultSnippet(content, 6);
            const marker = c[isError ? "red" : "green"]("⎿");
            const bodyLines = isError ? lines.map((line) => c.red(line)) : lines;
            this.write(`  ${marker}  ${bodyLines[0] ?? ""}\n`);
            for (const line of bodyLines.slice(1)) {
              this.write(`     ${line}\n`);
            }
            if (omitted > 0) {
              this.write(`${c.dim(`     … (${omitted} more line(s))`)}\n`);
            }
          }
        }
        break;
      }
      case "system": {
        this.closeStreamingBlock();
        this.ensureResponseStart();
        if (event.level === "error") this.write(`${c.red("✗")} ${event.text}\n`);
        else if (event.level === "warning") this.write(`${c.yellow("⚠")} ${event.text}\n`);
        else this.write(`${c.dim(`ℹ ${event.text}`)}\n`);
        break;
      }
      case "compact": {
        this.closeStreamingBlock();
        this.ensureResponseStart();
        this.write(
          `${c.cyan("✻")} Context compacted (${event.trigger}): ` +
            `${event.preTokens.toLocaleString("en-US")} → ${event.postTokens.toLocaleString("en-US")} est. tokens\n`,
        );
        break;
      }
      case "tombstone": {
        this.closeStreamingBlock();
        this.streamedText = "";
        this.write(`${c.dim("· partial response discarded; retrying")}\n`);
        break;
      }
      case "usage":
        break;
    }
  }

  endTurn(): void {
    this.closeStreamingBlock();
    this.streamedText = "";
    this.responseStarted = false;
    this.toolUses.clear();
  }

  printInterrupted(): void {
    this.write(`${this.colors.dim("Interrupted.")}\n`);
  }
}

export type PrintRendererOptions = {
  verbose: boolean;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
};

/** Headless text mode: assistant text goes to stdout; diagnostics to stderr. */
export class PrintRenderer {
  private wroteText = false;
  private endedWithNewline = true;
  private streamedThisResponse = false;
  private toolUses = new Map<string, { name: string; summary: string }>();
  private readonly stdout: NodeJS.WritableStream;
  private readonly stderr: NodeJS.WritableStream;
  private readonly options: PrintRendererOptions;

  constructor(options: PrintRendererOptions) {
    this.options = options;
    this.stdout = options.stdout ?? process.stdout;
    this.stderr = options.stderr ?? process.stderr;
  }

  handleEvent(event: QueryEvent): void {
    switch (event.type) {
      case "stream_request_start":
        this.toolUses.clear();
        this.streamedThisResponse = false;
        break;
      case "text_delta":
        if (event.text.length > 0) {
          this.streamedThisResponse = true;
          this.wroteText = true;
          this.stdout.write(event.text);
          this.endedWithNewline = event.text.endsWith("\n");
        }
        break;
      case "message": {
        const content = event.message.content;
        if (!Array.isArray(content)) break;
        if (event.message.role === "assistant") {
          if (!this.streamedThisResponse) {
            const textParts = extractTextParts(content);
            const joined = textParts.join("\n");
            if (joined !== "") {
              this.wroteText = true;
              this.stdout.write(joined);
              this.endedWithNewline = joined.endsWith("\n");
            }
          }
          for (const block of content) {
            if (!isToolUseBlock(block)) continue;
            const summary = toolUseSummary(block.name, (block.input ?? {}) as Record<string, unknown>);
            this.toolUses.set(block.id, { name: block.name, summary });
            if (this.options.verbose) {
              this.stderr.write(`[tool] ${block.name}(${summary})\n`);
            }
          }
        } else {
          for (const block of content) {
            if (!isToolResultBlock(block)) continue;
            if (this.options.verbose) {
              const contentText =
                typeof block.content === "string" ? block.content : JSON.stringify(block.content);
              const firstLine = contentText.split("\n")[0] ?? "";
              this.stderr.write(
                `[result${block.is_error ? " error" : ""}] ${firstLine.slice(0, 200)}\n`,
              );
            }
          }
        }
        break;
      }
      case "system":
        if (event.level === "warning") this.stderr.write(`ccpri: warning: ${event.text}\n`);
        else if (event.level === "error") this.stderr.write(`ccpri: error: ${event.text}\n`);
        else if (this.options.verbose) this.stderr.write(`ccpri: ${event.text}\n`);
        break;
      case "compact":
        if (this.options.verbose) {
          this.stderr.write(
            `ccpri: context compacted (${event.trigger}) ${event.preTokens} -> ${event.postTokens} est. tokens\n`,
          );
        }
        break;
      case "tombstone":
        if (this.options.verbose) this.stderr.write("ccpri: partial response discarded\n");
        break;
      case "usage":
        break;
    }
  }

  finish(): void {
    if (this.wroteText && !this.endedWithNewline) {
      this.stdout.write("\n");
      this.endedWithNewline = true;
    }
  }
}

