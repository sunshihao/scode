import * as fs from "node:fs/promises";
import { displayPath, errnoCode, errorMessage, resolvePath } from "../paths.ts";
import { buildTool } from "./types.ts";
import type { ToolResult } from "./types.ts";
import {
  checkFileReadState,
  filePermissionSubject,
  recordFileState,
  statOrNull,
  writePermissionForPath,
} from "./shared.ts";

type EditInput = {
  file_path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
};

function errorResult(message: string): ToolResult {
  return { content: message, isError: true, display: message };
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = 0;
  while (true) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) return count;
    count++;
    index = found + needle.length;
  }
}

export const EditTool = buildTool<EditInput>({
  name: "Edit",
  description:
    "Perform an exact string replacement in a file. You must Read the file before editing it. " +
    "old_string must match the file content exactly, including indentation, and must be unique " +
    "unless replace_all is true. Use the smallest old_string that clearly identifies the target (usually " +
    "2-4 adjacent lines). Edit fails if old_string is not found exactly once. " +
    "Use replace_all to rename a variable or replace every occurrence.",
  inputSchema: {
    type: "object",
    properties: {
      file_path: { type: "string", minLength: 1, description: "Path to the file to modify." },
      old_string: {
        type: "string",
        minLength: 1,
        description: "Exact text to find and replace (must be unique unless replace_all).",
      },
      new_string: {
        type: "string",
        description: "Replacement text (must differ from old_string; may be empty to delete).",
      },
      replace_all: {
        type: "boolean",
        description: "Replace every occurrence instead of requiring a unique match (default false).",
      },
    },
    required: ["file_path", "old_string", "new_string"],
    additionalProperties: false,
  },
  readOnly: false,
  destructive: true,
  summary(input) {
    return input.file_path;
  },
  checkPermissions(input, ctx) {
    return writePermissionForPath(ctx, input.file_path, "edit");
  },
  permissionSubject(input, ctx) {
    return filePermissionSubject(ctx, input.file_path);
  },
  async permissionMessage(input, ctx) {
    const abs = resolvePath(ctx.cwd, input.file_path);
    return `Edit file: ${displayPath(ctx.cwd, abs)}`;
  },
  async call(input, ctx): Promise<ToolResult> {
    const abs = resolvePath(ctx.cwd, input.file_path);
    const shown = displayPath(ctx.cwd, abs);
    if (input.old_string === input.new_string) {
      return errorResult("old_string and new_string are identical; nothing to change.");
    }
    const readError = await checkFileReadState(ctx, abs, "edit");
    if (readError) return errorResult(readError);
    const stat = await statOrNull(abs);
    if (stat === null) {
      return errorResult(
        `File does not exist: ${shown}. Use Write to create a new file.`,
      );
    }
    if (stat.isDirectory()) {
      return errorResult(`Path is a directory, not a file: ${shown}`);
    }
    let original: string;
    try {
      original = await fs.readFile(abs, "utf8");
    } catch (error) {
      if (errnoCode(error) === "ENOENT") {
        return errorResult(`File does not exist: ${shown}`);
      }
      return errorResult(`Failed to read ${shown}: ${errorMessage(error)}`);
    }
    const occurrences = countOccurrences(original, input.old_string);
    if (occurrences === 0) {
      return errorResult(
        `old_string was not found in ${shown}. Read the file again and copy the exact text, including whitespace.`,
      );
    }
    const replaceAll = input.replace_all === true;
    if (occurrences > 1 && !replaceAll) {
      return errorResult(
        `old_string appears ${occurrences} times in ${shown}. Provide more surrounding context so it is unique, or set replace_all: true.`,
      );
    }
    const updated = replaceAll
      ? original.split(input.old_string).join(input.new_string)
      : original.slice(0, original.indexOf(input.old_string)) +
        input.new_string +
        original.slice(original.indexOf(input.old_string) + input.old_string.length);
    try {
      await fs.writeFile(abs, updated, "utf8");
      const newStat = await fs.stat(abs);
      recordFileState(ctx, abs, newStat);
    } catch (error) {
      return errorResult(`Failed to write ${shown}: ${errorMessage(error)}`);
    }
    const replacements = replaceAll ? occurrences : 1;
    return {
      content: `Successfully replaced ${replacements} occurrence(s) in ${shown}.`,
      display: `Updated ${shown} (${replacements} replacement(s))`,
    };
  },
});
