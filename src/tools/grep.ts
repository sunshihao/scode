import * as fs from "node:fs/promises";
import * as path from "node:path";
import { displayPath, errorMessage, resolvePath } from "../paths.ts";
import { buildTool } from "./types.ts";
import type { ToolContext, ToolResult } from "./types.ts";
import { filePermissionSubject, readPermissionForPath } from "./shared.ts";
import { globToRegExp } from "./globMatch.ts";

type GrepInput = {
  pattern: string;
  path?: string;
  glob?: string;
  output_mode?: "content" | "files_with_matches" | "count";
  "-i"?: boolean;
  "-n"?: boolean;
  "-A"?: number;
  "-B"?: number;
  "-C"?: number;
  head_limit?: number;
  multiline?: boolean;
};

const IGNORED_DIRS = new Set([".git", "node_modules"]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 5000;
const MAX_OUTPUT_CHARS = 50_000;

type FileHit =
  | { kind: "content"; lines: string[]; matchCount: number }
  | { kind: "files" }
  | { kind: "count"; count: number };

function compileRegex(pattern: string, ignoreCase: boolean, global: boolean): RegExp {
  const flags = `${global ? "g" : ""}${ignoreCase ? "i" : ""}`;
  return new RegExp(pattern, flags);
}

async function collectFiles(
  baseAbs: string,
  baseIsFile: boolean,
  glob: string | undefined,
  signal: AbortSignal,
): Promise<string[]> {
  if (baseIsFile) return [baseAbs];
  const files: string[] = [];
  let matcher: RegExp | null = null;
  let matchBasenameOnly = true;
  if (glob) {
    matcher = globToRegExp(glob);
    matchBasenameOnly = !glob.includes("/");
  }
  async function walk(dir: string, relDir: string): Promise<void> {
    if (files.length >= MAX_FILES || signal.aborted) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= MAX_FILES || signal.aborted) return;
      const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        await walk(full, rel);
      } else if (entry.isFile()) {
        if (matcher) {
          const subject = matchBasenameOnly ? entry.name : rel;
          if (!matcher.test(subject)) continue;
        }
        files.push(full);
      }
    }
  }
  await walk(baseAbs, "");
  return files;
}

function formatContext(
  rel: string,
  lines: string[],
  index: number,
  isMatch: boolean,
  showLineNumbers: boolean,
): string {
  const lineNo = index + 1;
  const sep = isMatch ? ":" : "-";
  if (showLineNumbers) return `${rel}${sep}${lineNo}${sep}${lines[index] ?? ""}`;
  return `${rel}${sep}${lines[index] ?? ""}`;
}

async function searchFile(
  fileAbs: string,
  rel: string,
  regexSource: string,
  input: GrepInput,
  mode: "content" | "files_with_matches" | "count",
  signal: AbortSignal,
): Promise<FileHit | null> {
  if (signal.aborted) return null;
  let stat;
  try {
    stat = await fs.stat(fileAbs);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
  let buffer: Buffer;
  try {
    buffer = await fs.readFile(fileAbs);
  } catch {
    return null;
  }
  if (buffer.subarray(0, Math.min(8192, buffer.length)).includes(0)) return null;
  const text = buffer.toString("utf8");
  const ignoreCase = input["-i"] === true;
  const before = input["-B"] ?? input["-C"] ?? 0;
  const after = input["-A"] ?? input["-C"] ?? 0;
  const showLineNumbers = input["-n"] !== false;

  if (input.multiline === true) {
    const re = compileRegex(regexSource, ignoreCase, true);
    const match = re.exec(text);
    if (!match) return mode === "content" ? null : mode === "count" ? null : null;
    if (mode === "files_with_matches") return { kind: "files" };
    if (mode === "count") {
      re.lastIndex = 0;
      let count = 0;
      let match: RegExpExecArray | null;
      while ((match = re.exec(text)) !== null) {
        count++;
        if (match[0].length === 0) re.lastIndex++;
      }
      return count > 0 ? { kind: "count", count } : null;
    }
    const lineNo = text.slice(0, match.index).split("\n").length;
    return {
      kind: "content",
      lines: [`${rel}:${lineNo}:${match[0]}`],
      matchCount: 1,
    };
  }

  const lines = text.split(/\r?\n/);
  let re: RegExp;
  try {
    re = compileRegex(regexSource, ignoreCase, false);
  } catch {
    return null;
  }
  if (mode === "files_with_matches") {
    for (const line of lines) {
      if (re.test(line)) return { kind: "files" };
    }
    return null;
  }
  if (mode === "count") {
    let count = 0;
    for (const line of lines) if (re.test(line)) count++;
    return count > 0 ? { kind: "count", count } : null;
  }

  const matchedIndexes: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i] ?? "")) matchedIndexes.push(i);
  }
  if (matchedIndexes.length === 0) return null;
  const out: string[] = [];
  const emitted = new Set<number>();
  const matchedSet = new Set(matchedIndexes);
  let lastMatched = -1;
  for (const idx of matchedIndexes) {
    if (lastMatched !== -1 && idx - after > lastMatched + before + 1) {
      out.push("--");
    }
    const start = Math.max(0, idx - before);
    const end = Math.min(lines.length - 1, idx + after);
    for (let j = start; j <= end; j++) {
      if (emitted.has(j)) continue;
      emitted.add(j);
      out.push(formatContext(rel, lines, j, matchedSet.has(j), showLineNumbers));
    }
    lastMatched = idx;
  }
  return { kind: "content", lines: out, matchCount: matchedIndexes.length };
}

export const GrepTool = buildTool<GrepInput>({
  name: "Grep",
  description:
    "Search file contents with a regular expression (JavaScript RegExp syntax). " +
    "Use this instead of running grep/rg through Bash. " +
    "output_mode: 'files_with_matches' (default) returns paths, 'content' returns matching lines, " +
    "'count' returns match counts per file. " +
    "Use -i for case-insensitive, -A/-B/-C for context lines around content matches, " +
    "glob to filter files (e.g. '*.ts'), multiline for matches spanning lines, and head_limit to cap results.",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", minLength: 1, description: "Regular expression to search for." },
      path: { type: "string", description: "File or directory to search (default: working directory)." },
      glob: { type: "string", description: "Glob filter for file paths, e.g. `*.ts` or `src/**/*.tsx`." },
      output_mode: {
        type: "string",
        enum: ["content", "files_with_matches", "count"],
        description: "Output format (default: files_with_matches).",
      },
      "-i": { type: "boolean", description: "Case-insensitive search." },
      "-n": { type: "boolean", description: "Include line numbers in content mode (default true)." },
      "-A": { type: "integer", minimum: 0, maximum: 100, description: "Lines of context after a match." },
      "-B": { type: "integer", minimum: 0, maximum: 100, description: "Lines of context before a match." },
      "-C": { type: "integer", minimum: 0, maximum: 100, description: "Lines of context before and after a match." },
      head_limit: { type: "integer", minimum: 1, maximum: 10000, description: "Limit output lines (content) or files." },
      multiline: { type: "boolean", description: "Allow matches to span multiple lines." },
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
    return `Search contents in ${displayPath(ctx.cwd, resolvePath(ctx.cwd, input.path ?? "."))}`;
  },
  async call(input, ctx: ToolContext): Promise<ToolResult> {
    // Validate the regex up front so errors are reported clearly.
    try {
      compileRegex(input.pattern, input["-i"] === true, false);
    } catch (error) {
      return { content: `Invalid regular expression: ${errorMessage(error)}`, isError: true };
    }
    const baseAbs = resolvePath(ctx.cwd, input.path ?? ".");
    let stat;
    try {
      stat = await fs.stat(baseAbs);
    } catch (error) {
      return { content: `Search path does not exist: ${input.path ?? "."} (${errorMessage(error)})`, isError: true };
    }
    if (input.multiline === true && stat.isDirectory()) {
      // Allowed: multiline applies per file.
    }
    const mode = input.output_mode ?? "files_with_matches";
    const files = await collectFiles(baseAbs, stat.isFile(), input.glob, ctx.signal);
    if (files.length === 0 && !stat.isFile()) {
      return { content: "No files found to search.", display: "No files found" };
    }

    const outputLines: string[] = [];
    const hitFiles: string[] = [];
    const counts: string[] = [];
    let totalMatches = 0;
    let truncatedByHead = false;
    let truncatedByChars = false;
    let outputChars = 0;
    const headLimit = input.head_limit;

    for (const fileAbs of files) {
      if (ctx.signal.aborted) break;
      const rel = displayPath(ctx.cwd, fileAbs);
      const hit = await searchFile(
        fileAbs,
        rel,
        input.pattern,
        input,
        mode,
        ctx.signal,
      );
      if (hit === null) continue;
      if (hit.kind === "files") {
        if (headLimit !== undefined && hitFiles.length >= headLimit) {
          truncatedByHead = true;
          break;
        }
        hitFiles.push(rel);
      } else if (hit.kind === "count") {
        if (headLimit !== undefined && counts.length >= headLimit) {
          truncatedByHead = true;
          break;
        }
        counts.push(`${rel}:${hit.count}`);
        totalMatches += hit.count;
      } else if (hit.kind === "content") {
        totalMatches += hit.matchCount;
        for (const line of hit.lines) {
          if (headLimit !== undefined && outputLines.length >= headLimit) {
            truncatedByHead = true;
            break;
          }
          if (outputChars + line.length + 1 > MAX_OUTPUT_CHARS) {
            truncatedByChars = true;
            break;
          }
          outputLines.push(line);
          outputChars += line.length + 1;
        }
        if (truncatedByHead || truncatedByChars) break;
      }
    }
    if (mode === "files_with_matches") {
      if (hitFiles.length === 0) return { content: "No matches found.", display: "No matches found" };
      const content =
        hitFiles.join("\n") +
        (truncatedByHead ? `\n... [results limited to ${headLimit} files]` : "");
      return {
        content,
        display: `Found ${hitFiles.length} matching file(s)${truncatedByHead ? " (truncated)" : ""}`,
      };
    }
    if (mode === "count") {
      if (counts.length === 0) return { content: "No matches found.", display: "No matches found" };
      return {
        content:
          counts.join("\n") +
          (truncatedByHead ? `\n... [results limited to ${headLimit} files]` : ""),
        display: `${totalMatches} match(es) in ${counts.length} file(s)`,
      };
    }
    if (outputLines.length === 0) return { content: "No matches found.", display: "No matches found" };
    const truncNote =
      truncatedByHead || truncatedByChars
        ? `\n... [results truncated${truncatedByHead ? ` at ${headLimit} lines` : ""}${truncatedByChars ? " by output size limit" : ""}]`
        : "";
    return {
      content: outputLines.join("\n") + truncNote,
      display: `Found ${totalMatches} match(es) in content`,
    };
  },
});
