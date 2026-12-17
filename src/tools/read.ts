import * as fs from "node:fs/promises";
import { displayPath, errnoCode, errorMessage, resolvePath } from "../paths.ts";
import { buildTool } from "./types.ts";
import type { ToolResult } from "./types.ts";
import {
  filePermissionSubject,
  readPermissionForPath,
  recordFileState,
} from "./shared.ts";

type ReadInput = {
  file_path: string;
  offset?: number;
  limit?: number;
};

const MAX_LINES = 2000;
const MAX_CHARS = 50_000;

function errorResult(message: string): ToolResult {
  return { content: message, isError: true, display: message };
}

export const ReadTool = buildTool<ReadInput>({
  name: "Read",
  description:
    "Read a text file from the filesystem. Returns line-numbered content. " +
    "file_path may be absolute or relative to the working directory. " +
    "Use offset (1-based line number) and limit (max 2000 lines) for large files. " +
    "You must Read an existing file before editing or overwriting it with Edit/Write. " +
    "Do not use Bash (cat/head/tail) when this tool can do the job.",
  inputSchema: {
    type: "object",
    properties: {
      file_path: { type: "string", minLength: 1, description: "Path to the file to read." },
      offset: {
        type: "integer",
        minimum: 1,
        description: "1-based line number to start reading from.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_LINES,
        description: "Maximum number of lines to read (default 2000).",
      },
    },
    required: ["file_path"],
    additionalProperties: false,
  },
  readOnly: true,
  destructive: false,
  summary(input) {
    if (input.offset !== undefined || input.limit !== undefined) {
      const start = input.offset ?? 1;
      const end = input.limit ? start + input.limit - 1 : "";
      return `${input.file_path}:${start}-${end}`;
    }
    return input.file_path;
  },
  checkPermissions(input, ctx) {
    return readPermissionForPath(ctx, input.file_path);
  },
  permissionSubject(input, ctx) {
    return filePermissionSubject(ctx, input.file_path);
  },
  async permissionMessage(input, ctx) {
    const abs = resolvePath(ctx.cwd, input.file_path);
    return `Read file: ${displayPath(ctx.cwd, abs)}`;
  },
  async call(input, ctx): Promise<ToolResult> {
    const abs = resolvePath(ctx.cwd, input.file_path);
    const shown = displayPath(ctx.cwd, abs);
    let stat;
    try {
      stat = await fs.stat(abs);
    } catch (error) {
      if (errnoCode(error) === "ENOENT") {
        return errorResult(`File does not exist: ${shown}`);
      }
      return errorResult(`Cannot access ${shown}: ${errorMessage(error)}`);
    }
    if (stat.isDirectory()) {
      return errorResult(
        `Path is a directory, not a file: ${shown}. Use Glob to list its contents.`,
      );
    }
    if (!stat.isFile()) {
      return errorResult(`Path is not a regular file: ${shown}`);
    }
    let buffer: Buffer;
    try {
      buffer = await fs.readFile(abs);
    } catch (error) {
      return errorResult(`Failed to read ${shown}: ${errorMessage(error)}`);
    }
    const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
    if (sample.includes(0)) {
      return errorResult(
        `Cannot read binary file ${shown} (${stat.size} bytes). This tool only reads text files.`,
      );
    }

    recordFileState(ctx, abs, stat);
    const text = buffer.toString("utf8");
    const lines = text.length === 0 ? [] : text.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "" && text.endsWith("\n")) {
      lines.pop();
    }
    if (lines.length === 0) {
      return {
        content: "(empty file)",
        display: `Read ${shown} (empty file)`,
      };
    }

    const offset = input.offset ?? 1;
    const limit = input.limit ?? MAX_LINES;
    if (offset > lines.length) {
      return errorResult(
        `Offset ${offset} is beyond the end of ${shown} (${lines.length} line(s)).`,
      );
    }
    const start = offset - 1;
    const end = Math.min(lines.length, start + limit);
    const out: string[] = [];
    let used = 0;
    let shownLines = 0;
    for (let i = start; i < end; i++) {
      const line = `${String(i + 1).padStart(6)}→${lines[i] ?? ""}`;
      if (used + line.length + 1 > MAX_CHARS) {
        if (shownLines === 0) {
          out.push(line.slice(0, MAX_CHARS));
          shownLines = 1;
        }
        break;
      }
      out.push(line);
      used += line.length + 1;
      shownLines++;
    }
    const stoppedByChars = start + shownLines < end;
    const hasMore = start + shownLines < lines.length;
    if (hasMore) {
      out.push(
        `\n... [${lines.length - (start + shownLines)} more line(s); ` +
          `continue with offset=${start + shownLines + 1}${stoppedByChars ? " (output character limit reached)" : ""}]`,
      );
    }
    const content = out.join("\n");
    return {
      content,
      display: `Read ${shown} (lines ${offset}-${start + shownLines} of ${lines.length})`,
    };
  },
});
