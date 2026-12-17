import * as fs from "node:fs/promises";
import * as path from "node:path";
import { displayPath, errorMessage, resolvePath } from "../paths.ts";
import { buildTool } from "./types.ts";
import type { ToolResult } from "./types.ts";
import { filePermissionSubject, readPermissionForPath } from "./shared.ts";
import { globToRegExp } from "./globMatch.ts";

type GlobInput = {
  pattern: string;
  path?: string;
};

const IGNORED_DIRS = new Set([".git", "node_modules"]);
const MAX_RESULTS = 200;
const MAX_DEPTH = 24;

export const GlobTool = buildTool<GlobInput>({
  name: "Glob",
  description:
    "Find files by glob pattern. Supports *, **, ?, {a,b} and [abc]. " +
    "Searches recursively under path (default: working directory), skipping .git and node_modules. " +
    "Returns matching file paths sorted alphabetically. Use this instead of `find` or `ls -R`.",
  inputSchema: {
    type: "object",
    properties: {
      pattern: {
        type: "string",
        minLength: 1,
        description: "Glob pattern, e.g. `**/*.ts` or `src/**/*.{ts,tsx}`.",
      },
      path: {
        type: "string",
        description: "Directory to search in (default: working directory).",
      },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
  readOnly: true,
  destructive: false,
  summary(input) {
    return input.path ? `${input.pattern} in ${input.path}` : input.pattern;
  },
  checkPermissions(input, ctx) {
    return readPermissionForPath(ctx, input.path ?? ".");
  },
  permissionSubject(input, ctx) {
    return filePermissionSubject(ctx, input.path ?? ".");
  },
  async permissionMessage(input, ctx) {
    return `Search files in ${displayPath(ctx.cwd, resolvePath(ctx.cwd, input.path ?? "."))}`;
  },
  async call(input, ctx): Promise<ToolResult> {
    const baseAbs = resolvePath(ctx.cwd, input.path ?? ".");
    let stat;
    try {
      stat = await fs.stat(baseAbs);
    } catch (error) {
      return {
        content: `Cannot search ${input.path ?? "."}: ${errorMessage(error)}`,
        isError: true,
      };
    }
    if (!stat.isDirectory()) {
      return {
        content: `Search path is not a directory: ${input.path}`,
        isError: true,
      };
    }
    let matcher: RegExp;
    try {
      matcher = globToRegExp(input.pattern);
    } catch (error) {
      return { content: `Invalid glob pattern: ${errorMessage(error)}`, isError: true };
    }
    const matches: string[] = [];
    let truncated = false;

    async function walk(dir: string, relDir: string, depth: number): Promise<void> {
      if (depth > MAX_DEPTH) return;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (ctx.signal.aborted) return;
        const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          await walk(full, rel, depth + 1);
          if (matches.length >= MAX_RESULTS) return;
        } else if (entry.isFile() || entry.isSymbolicLink()) {
          if (matcher.test(rel)) {
            if (matches.length >= MAX_RESULTS) {
              truncated = true;
              return;
            }
            matches.push(full);
          }
        }
      }
    }

    await walk(baseAbs, "", 0);
    if (matches.length === 0) {
      return { content: "No files found.", display: "No files found" };
    }
    const shownPaths = matches.map((p) => displayPath(ctx.cwd, p));
    shownPaths.sort((a, b) => a.localeCompare(b));
    const content =
      shownPaths.join("\n") +
      (truncated ? `\n... [results limited to ${MAX_RESULTS} files]` : "");
    return {
      content,
      display: `Found ${shownPaths.length} file(s)${truncated ? " (truncated)" : ""}`,
    };
  },
});
