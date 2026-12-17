import * as fs from "node:fs/promises";
import * as path from "node:path";
import { displayPath, errorMessage, resolvePath } from "../paths.ts";
import { buildTool } from "./types.ts";
import type { ToolResult } from "./types.ts";
import {
  checkFileReadState,
  filePermissionSubject,
  recordFileState,
  statOrNull,
  writePermissionForPath,
} from "./shared.ts";

type WriteInput = {
  file_path: string;
  content: string;
};

function errorResult(message: string): ToolResult {
  return { content: message, isError: true, display: message };
}

export const WriteTool = buildTool<WriteInput>({
  name: "Write",
  description:
    "Write a complete file to the filesystem, creating parent directories as needed. " +
    "Overwrites the file if it exists. If the file already exists you must Read it first; " +
    "prefer Edit for small changes to existing files. Use this for new files or full rewrites.",
  inputSchema: {
    type: "object",
    properties: {
      file_path: { type: "string", minLength: 1, description: "Path to write." },
      content: { type: "string", description: "Full file content (no line-number prefixes)." },
    },
    required: ["file_path", "content"],
    additionalProperties: false,
  },
  readOnly: false,
  destructive: true,
  summary(input) {
    return input.file_path;
  },
  checkPermissions(input, ctx) {
    return writePermissionForPath(ctx, input.file_path, "write");
  },
  permissionSubject(input, ctx) {
    return filePermissionSubject(ctx, input.file_path);
  },
  async permissionMessage(input, ctx) {
    const abs = resolvePath(ctx.cwd, input.file_path);
    const existing = await statOrNull(abs);
    return `${existing ? "Overwrite" : "Create"} file: ${displayPath(ctx.cwd, abs)}`;
  },
  async call(input, ctx): Promise<ToolResult> {
    const abs = resolvePath(ctx.cwd, input.file_path);
    const shown = displayPath(ctx.cwd, abs);
    const readError = await checkFileReadState(ctx, abs, "overwrite");
    if (readError) return errorResult(readError);
    try {
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, input.content, "utf8");
      const stat = await fs.stat(abs);
      recordFileState(ctx, abs, stat);
      const lineCount = input.content.length === 0 ? 0 : input.content.split(/\r?\n/).length;
      return {
        content: `Successfully wrote ${Buffer.byteLength(input.content, "utf8")} bytes to ${shown}.`,
        display: `Wrote ${shown} (${lineCount} line(s), ${Buffer.byteLength(input.content, "utf8")} bytes)`,
      };
    } catch (error) {
      return errorResult(`Failed to write ${shown}: ${errorMessage(error)}`);
    }
  },
});
